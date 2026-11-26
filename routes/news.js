const express = require("express");
const crypto = require("node:crypto");
const https = require("https");
const httpClient = require("../helper/httpClient");
const News = require("../models/news");
const NewsIn = require("../models/newsIn");
const { requireAdmin } = require("../helper/authMiddleware");
const { getGlobalFeedPage, isValidCountry, isValidLanguage } = require("../helper/globalNews");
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

const savedNewsHandler = (Model) => async (req, res) => {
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
    const result = await Model.paginate(query, {
      page,
      limit,
      sort: discovery.mongoSort,
      select: "title description url urlToImage publishedAt category source",
      lean: true,
    });
    return res.json({ currentPage: result.page, totalPages: result.totalPages, totalArticles: result.totalDocs, articles: result.docs });
  } catch (_error) {
    return res.status(500).json({ error: "Failed to fetch news." });
  }
};

router.get("/new/pagination", savedNewsHandler(News));
router.get("/newIn/pagination", savedNewsHandler(NewsIn));
router.get("/search/us", savedNewsHandler(News));
router.get("/search/in", savedNewsHandler(NewsIn));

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
  const country = req.query.country ?? "world";
  if (typeof country !== "string" || !isValidCountry(country)) return res.status(400).json({ error: "Invalid news country filter." });
  const language = req.query.language ?? "en";
  if (typeof language !== "string" || !isValidLanguage(language)) return res.status(400).json({ error: "Invalid news language filter." });
  // GDELT has no stable pagination; deep pages come from the cached large batch.
  if (page * limit > 250) return res.json({ provider: "GDELT", currentPage: page, totalPages: page - 1, totalArticles: 250, hasMore: false, articles: [] });

  try {
    const result = await getGlobalFeedPage(
      { term: term.value, category: category.value, country, language, freshness: discovery.freshness, sort: discovery.sort },
      page,
      limit,
    );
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

router.post("/fetch-categories/us", requireNewsRefreshAccess, async (_req, res) => {
  if (!process.env.NEWS_API_KEY) return res.status(503).json({ error: "News provider is not configured." });
  try {
    const batches = await Promise.all(CATEGORIES.map(async (category) => {
      // NewsAPI has no "politics" category, so use a keyword query for it.
      const filter = category === "politics" ? { q: "politics" } : { category };
      const response = await httpClient.get("https://newsapi.org/v2/top-headlines", {
        params: { ...filter, country: "us", pageSize: 10, apiKey: process.env.NEWS_API_KEY },
      });
      return { category, articles: (response.data.articles || []).filter((article) => hasUsableFields(article) && article.urlToImage) };
    }));
    const saved = await saveArticles(News, batches);
    return res.status(200).json({ message: `Fetched ${saved} US articles across ${CATEGORIES.length} categories.` });
  } catch (error) {
    logger.error("newsapi_ingestion_failed", { code: error.response?.status || error.code || "unknown" });
    return res.status(500).json({ error: "Failed to fetch US news." });
  }
});

router.post("/fetch-categories/in", requireNewsRefreshAccess, async (_req, res) => {
  if (!process.env.GNEWS_API_KEY) return res.status(503).json({ error: "News provider is not configured." });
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
  if (batches.length === 0) return res.status(502).json({ error: "Failed to fetch India news." });
  try {
    const saved = await saveArticles(NewsIn, batches);
    return res.status(200).json({ message: `Fetched ${saved} India articles across ${batches.length} categories.` });
  } catch (error) {
    logger.error("gnews_ingestion_failed", { code: error.code || "unknown" });
    return res.status(500).json({ error: "Failed to save India news." });
  }
});

module.exports = router;
