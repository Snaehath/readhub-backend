const express = require("express");
const crypto = require("node:crypto");
const https = require("https");
const httpClient = require("../helper/httpClient");
const News = require("../models/news");
const NewsIn = require("../models/newsIn");
const { requireAdmin } = require("../helper/authMiddleware");
const { getGlobalFeedPage, isValidCountry, isValidLanguage, normalizeCountries } = require("../helper/globalNews");
const logger = require("../helper/logger");

const router = express.Router();
router.use((req, res, next) => {
  if (req.method === "GET") {
    res.set("Cache-Control", "public, max-age=0, s-maxage=60, stale-while-revalidate=300");
  }
  next();
});

// Force IPv4 for GNews on Render, whose IPv6 egress the provider rejects.
const ipv4Agent = new https.Agent({ family: 4 });
const CATEGORIES = ["technology", "business", "politics", "health", "sports", "science", "entertainment"];
const allowedCategories = new Set(CATEGORIES);
const SAVED_ARTICLE_LIMIT = 50;
// GNews names "politics" as "nation".
const gnewsCategoryMap = { ...Object.fromEntries(CATEGORIES.map((category) => [category, category])), politics: "nation" };

// ---------------------------------------------------------------------------
// Query parsing
// ---------------------------------------------------------------------------

const readCategory = (value) => {
  if (value === undefined || value === "all") return { value: null };
  if (typeof value !== "string" || !allowedCategories.has(value)) return { error: true };
  return { value };
};

const getPagination = (query) => {
  const page = Number.parseInt(query.page, 10);
  const limit = Number.parseInt(query.limit, 10);
  return {
    page: Number.isSafeInteger(page) && page > 0 ? Math.min(page, 10000) : 1,
    limit: Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 50) : 12,
  };
};

const FRESHNESS_HOURS = { "24h": 24, "7d": 168, "30d": 720 };

const readDiscoveryOptions = (query) => {
  const sort = query.sort === undefined ? "latest" : query.sort;
  const freshness = query.freshness === undefined ? "any" : query.freshness;
  if (!["latest", "oldest"].includes(sort) || !["any", "24h", "7d", "30d"].includes(freshness)) return null;
  const hours = FRESHNESS_HOURS[freshness];
  return {
    sort,
    freshness,
    mongoSort: { publishedAt: sort === "oldest" ? 1 : -1 },
    dateFilter: hours ? { publishedAt: { $gte: new Date(Date.now() - hours * 60 * 60 * 1000) } } : {},
  };
};

const readSearchTerm = (q) => {
  if (q === undefined) return { value: "" };
  if (typeof q !== "string") return { error: "Search query must be a string." };
  if (q.length > 100) return { error: "Search query must be 100 characters or fewer." };
  return { value: q.trim() };
};

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---------------------------------------------------------------------------
// Saved US / India collections
// ---------------------------------------------------------------------------

const savedNewsHandler = (region) => async (req, res) => {
  const Model = SAVED_FEEDS[region].model;
  const { page, limit } = getPagination(req.query);
  const category = readCategory(req.query.category);
  if (category.error) return res.status(400).json({ error: "Invalid news category." });
  const discovery = readDiscoveryOptions(req.query);
  if (!discovery) return res.status(400).json({ error: "Invalid sort or freshness option." });
  const term = readSearchTerm(req.query.q);
  if (term.error) return res.status(400).json({ error: term.error });

  const query = { ...discovery.dateFilter };
  if (category.value) query.category = category.value;
  if (term.value) {
    const regex = { $regex: escapeRegex(term.value), $options: "i" };
    query.$or = [{ title: regex }, { description: regex }];
  }
  try {
    if (req.query.refresh === "1") {
      res.set("Cache-Control", "no-store");
      await refreshSavedFeed(region, REFRESH_WAIT_MS);
    } else {
      // Ordinary reads keep the feed current too. Readers only wait for new
      // headlines when the saved ones are over a day old.
      const age = Date.now() - ((await lastUpdated(region)) || 0);
      await refreshSavedFeed(region, age > SAVED_OUTDATED_MS ? OUTDATED_WAIT_MS : 0);
    }
    const result = await Model.paginate(query, {
      page,
      limit,
      sort: discovery.mongoSort,
      select: "title description url urlToImage publishedAt category source",
      lean: true,
    });
    const updatedAt = await lastUpdated(region);
    return res.json({
      currentPage: result.page,
      totalPages: result.totalPages,
      totalArticles: result.totalDocs,
      updatedAt: updatedAt ? new Date(updatedAt).toISOString() : undefined,
      articles: result.docs,
    });
  } catch (_error) {
    return res.status(500).json({ error: "Failed to fetch news." });
  }
};

router.get("/new/pagination", savedNewsHandler("us"));
router.get("/newIn/pagination", savedNewsHandler("in"));
router.get("/search/us", savedNewsHandler("us"));
router.get("/search/in", savedNewsHandler("in"));

// ---------------------------------------------------------------------------
// Global feed (GDELT with GNews fallback, cached; see helper/globalNews.js)
// ---------------------------------------------------------------------------

async function globalFeedHandler(req, res) {
  const { page, limit } = getPagination(req.query);
  const category = readCategory(req.query.category);
  if (category.error) return res.status(400).json({ error: "Invalid news category." });
  const discovery = readDiscoveryOptions(req.query);
  if (!discovery) return res.status(400).json({ error: "Invalid sort or freshness option." });
  const term = readSearchTerm(req.query.q);
  if (term.error) return res.status(400).json({ error: term.error });
  // "countries" (2-10 codes) is the "All my regions" feed; otherwise one "country".
  let country;
  if (req.query.countries !== undefined) {
    country = normalizeCountries(req.query.countries);
    if (!country) return res.status(400).json({ error: "Choose between 2 and 10 valid regions." });
  } else {
    country = req.query.country ?? "world";
    if (typeof country !== "string" || !isValidCountry(country)) return res.status(400).json({ error: "Invalid news country filter." });
  }
  const language = req.query.language ?? "en";
  if (typeof language !== "string" || !isValidLanguage(language)) return res.status(400).json({ error: "Invalid news language filter." });
  // GDELT has no stable pagination; deep pages come from the cached large batch.
  if (page * limit > 250) return res.json({ provider: "GDELT", currentPage: page, totalPages: page - 1, totalArticles: 250, hasMore: false, articles: [] });

  try {
    const result = await getGlobalFeedPage(
      { term: term.value, category: category.value, country, language, freshness: discovery.freshness, sort: discovery.sort },
      page,
      limit,
      { forceRefresh: req.query.refresh === "1" && page === 1 },
    );
    if (req.query.refresh === "1") res.set("Cache-Control", "no-store");
    return res.json({
      provider: result.provider,
      currentPage: page,
      totalPages: result.hasMore ? page + 1 : page,
      totalArticles: result.totalArticles,
      totalIsEstimate: result.totalIsEstimate,
      hasMore: result.hasMore,
      fetchedAt: result.fetchedAt,
      articles: result.articles,
    });
  } catch (error) {
    logger.error("global_news_failed", { code: error.response?.status || error.code || "unknown" });
    res.set("Retry-After", "30");
    return res.status(503).json({ error: "The global news feed is busy right now. Please try again in a moment, or pick United States or India for the saved feed." });
  }
}

router.get("/world/pagination", globalFeedHandler);
router.get("/search/world", globalFeedHandler);

// ---------------------------------------------------------------------------
// Ingestion (admin or trusted scheduler)
// ---------------------------------------------------------------------------

function requireNewsRefreshAccess(req, res, next) {
  const configuredSecret = process.env.NEWS_INGESTION_CRON_SECRET;
  const suppliedSecret = req.get("x-cron-secret");
  if (configuredSecret && suppliedSecret) {
    const expected = Buffer.from(configuredSecret);
    const supplied = Buffer.from(suppliedSecret);
    if (expected.length === supplied.length && crypto.timingSafeEqual(expected, supplied)) return next();
  }
  return requireAdmin(req, res, next);
}

// Upsert by title (adding the category to existing rows), then keep only the
// newest SAVED_ARTICLE_LIMIT articles.
async function saveArticles(Model, batches) {
  const operations = batches.flatMap(({ category, articles }) => articles.map((article) => ({
    updateOne: {
      filter: { title: article.title },
      update: {
        $setOnInsert: {
          title: article.title,
          description: article.description,
          content: article.content,
          url: article.url,
          urlToImage: article.urlToImage || article.image,
          publishedAt: article.publishedAt,
          source: { name: article.source?.name },
        },
        $addToSet: { category },
      },
      upsert: true,
    },
  })));
  if (operations.length) await Model.bulkWrite(operations, { ordered: false });

  const cutoff = await Model.find().sort({ publishedAt: -1 }).skip(SAVED_ARTICLE_LIMIT - 1).limit(1).select("publishedAt").lean();
  if (cutoff.length) await Model.deleteMany({ publishedAt: { $lt: cutoff[0].publishedAt } });
  return operations.length;
}

const hasUsableFields = (article) => article?.title && article.description && article.url && article.publishedAt && article.title !== "[Removed]";

async function ingestUs() {
  const batches = await Promise.all(CATEGORIES.map(async (category) => {
    // NewsAPI has no "politics" category, so use a keyword query for it.
    const filter = category === "politics" ? { q: "politics" } : { category };
    const response = await httpClient.get("https://newsapi.org/v2/top-headlines", {
      params: { ...filter, country: "us", pageSize: 10, apiKey: process.env.NEWS_API_KEY },
    });
    return { category, articles: (response.data.articles || []).filter((article) => hasUsableFields(article) && article.urlToImage) };
  }));
  return { saved: await saveArticles(News, batches), categories: batches.length };
}

async function ingestIn() {
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const batches = [];
  // GNews free plans reject bursts, so categories are fetched sequentially.
  for (const category of CATEGORIES) {
    try {
      const response = await httpClient.get("https://gnews.io/api/v4/top-headlines", {
        httpsAgent: ipv4Agent,
        params: { country: "in", lang: "en", category: gnewsCategoryMap[category], max: 10, apikey: process.env.GNEWS_API_KEY },
      });
      batches.push({ category, articles: (response.data.articles || []).filter(hasUsableFields) });
    } catch (error) {
      logger.warn("gnews_category_failed", { category, code: error.response?.status || error.code || "unknown" });
    }
    await delay(1200);
  }
  if (batches.length === 0) {
    const error = new Error("Every GNews category request failed.");
    error.code = "GNEWS_UNAVAILABLE";
    throw error;
  }
  return { saved: await saveArticles(NewsIn, batches), categories: batches.length };
}

const SAVED_FEEDS = {
  us: { model: News, ingest: ingestUs, envKey: "NEWS_API_KEY", label: "US" },
  in: { model: NewsIn, ingest: ingestIn, envKey: "GNEWS_API_KEY", label: "India" },
};

// --- On-demand refresh of the saved feeds ----------------------------------
// There is no scheduler (free-tier hosting), so reading or refreshing a saved
// feed pulls new headlines when the saved copy is old. Each region ingests at most once per
// SAVED_STALE_MS (at most 8 runs a day, within the NewsAPI/GNews free quotas),
// one run at a time, and waits SAVED_RETRY_MS after a failure.

const SAVED_STALE_MS = 3 * 60 * 60 * 1000;
const SAVED_RETRY_MS = 15 * 60 * 1000;
const SAVED_OUTDATED_MS = 24 * 60 * 60 * 1000;
// Longer runs keep going in the background; the reader gets the current feed.
const REFRESH_WAIT_MS = 30000;
const OUTDATED_WAIT_MS = 15000;
const ingestState = {
  us: { lastSuccess: 0, lastAttempt: 0, running: null },
  in: { lastSuccess: 0, lastAttempt: 0, running: null },
};

/** When the region last got new articles (memory, or the newest document's ObjectId after a restart). */
async function lastUpdated(region) {
  const state = ingestState[region];
  if (state.lastSuccess) return state.lastSuccess;
  const newest = await SAVED_FEEDS[region].model.findOne().sort({ _id: -1 }).select("_id").lean().catch(() => null);
  if (newest) state.lastSuccess = newest._id.getTimestamp().getTime();
  return state.lastSuccess || null;
}

function runIngestion(region) {
  const state = ingestState[region];
  if (state.running) return state.running;
  state.lastAttempt = Date.now();
  state.running = SAVED_FEEDS[region].ingest()
    .then((result) => {
      state.lastSuccess = Date.now();
      logger.info("saved_feed_ingested", { region, saved: result.saved, categories: result.categories });
      return result;
    })
    .finally(() => { state.running = null; });
  return state.running;
}

/** Start an ingestion if the region is due one, and wait up to waitMs for it. */
async function refreshSavedFeed(region, waitMs) {
  const state = ingestState[region];
  if (!process.env[SAVED_FEEDS[region].envKey]) return;
  if (!state.running) {
    const updated = (await lastUpdated(region)) || 0;
    if (Date.now() - updated < SAVED_STALE_MS || Date.now() - state.lastAttempt < SAVED_RETRY_MS) return;
  }
  const run = runIngestion(region).catch((error) => {
    logger.warn("saved_feed_refresh_failed", { region, code: error.response?.status || error.code || "unknown" });
  });
  if (waitMs) await Promise.race([run, new Promise((resolve) => setTimeout(resolve, waitMs).unref())]);
}

const ingestionRoute = (region) => async (_req, res) => {
  const feed = SAVED_FEEDS[region];
  if (!process.env[feed.envKey]) return res.status(503).json({ error: "News provider is not configured." });
  try {
    const { saved, categories } = await runIngestion(region);
    return res.status(200).json({ message: `Fetched ${saved} ${feed.label} articles across ${categories} categories.` });
  } catch (error) {
    logger.error("news_ingestion_failed", { region, code: error.response?.status || error.code || "unknown" });
    return res.status(502).json({ error: `Failed to fetch ${feed.label} news.` });
  }
};

router.post("/fetch-categories/us", requireNewsRefreshAccess, ingestionRoute("us"));
router.post("/fetch-categories/in", requireNewsRefreshAccess, ingestionRoute("in"));

module.exports = router;
