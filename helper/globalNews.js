const crypto = require("node:crypto");
const https = require("https");
const httpClient = require("./httpClient");
const FeedCache = require("../models/feedCache");
const { fetchDescription } = require("./scraperAgent");
const { inferCategory } = require("./newsCategory");
const logger = require("./logger");

// ---------------------------------------------------------------------------
// GDELT DOC is free and global but slow (often 10-30s per query) and strictly
// rate-limited (one request per ~5s per IP, answered with a plain-text 200).
// So users never wait on it directly when avoidable:
//   * results are cached in memory and MongoDB (stale-while-revalidate),
//   * all GDELT calls go through one queue spaced GDELT_SPACING_MS apart,
//   * identical in-flight requests share one promise,
//   * the first page uses a small batch; the large batch is fetched only when
//     someone pages past it.
// Nothing runs on a timer: feeds are fetched only when someone asks, which keeps
// free-tier hosting (Render) and database (MongoDB M0) usage low. Only plain
// feeds are persisted; search results stay in memory.
// ---------------------------------------------------------------------------

const FRESH_MS = 4 * 60 * 60 * 1000;
// A GNews fallback feed is only a stand-in, so GDELT is tried again soon.
const FALLBACK_FRESH_MS = 5 * 60 * 1000;
const STALE_MS = 24 * 60 * 60 * 1000;
// A manual refresh re-fetches only when the cached feed is at least this old,
// so repeated clicks can't hammer GDELT.
const MIN_REFRESH_MS = 2 * 60 * 1000;
const GDELT_SPACING_MS = 6000;
const GDELT_TIMEOUT_MS = 30000;
const SMALL_BATCH = 75;
const LARGE_BATCH = 250;
const MEMORY_CACHE_MAX = 200;
const GNEWS_DAILY_FALLBACK_LIMIT = 80;
// After GDELT throttles us, stop calling it for a while; retrying only extends the penalty.
const GDELT_COOLDOWN_MS = 2 * 60 * 1000;

const ipv4Agent = new https.Agent({ family: 4 });

const gdeltCategoryTerms = {
  technology: "technology OR software OR cybersecurity OR \"artificial intelligence\"",
  business: "business OR economy OR markets OR companies",
  politics: "politics OR election OR government OR parliament",
  health: "health OR medicine OR hospital OR disease",
  sports: "sports OR football OR cricket OR basketball",
  science: "science OR research OR space OR climate",
  entertainment: "entertainment OR film OR music OR television",
};
const gnewsCategoryMap = {
  technology: "technology", business: "business", politics: "nation", health: "health",
  sports: "sports", science: "science", entertainment: "entertainment",
};
const gdeltCountryMap = {
  us: "unitedstates", in: "india",
  gb: "unitedkingdom", ca: "canada", au: "australia", fr: "france", de: "germany",
  es: "spain", it: "italy", br: "brazil", mx: "mexico", jp: "japan", kr: "southkorea",
  cn: "china", ru: "russia", za: "southafrica", ng: "nigeria", eg: "egypt",
  ae: "unitedarabemirates", sg: "singapore",
  bd: "bangladesh", id: "indonesia", my: "malaysia", pk: "pakistan", ph: "philippines",
  th: "thailand", vn: "vietnam", sa: "saudiarabia", tr: "turkey", ua: "ukraine",
  pl: "poland", nl: "netherlands", se: "sweden", ch: "switzerland", ke: "kenya",
  gh: "ghana", ma: "morocco", il: "israel", pt: "portugal", ar: "argentina",
  cl: "chile", co: "colombia", pe: "peru",
};
const gdeltLanguageMap = {
  en: "english", ar: "arabic", zh: "chinese", fr: "french", de: "german", hi: "hindi",
  it: "italian", ja: "japanese", ko: "korean", pt: "portuguese", ru: "russian",
  es: "spanish", tr: "turkish",
};
const DEFAULT_GLOBAL_TERMS = "world OR government OR election OR economy OR business OR technology OR sports OR science OR health";

const isValidCountry = (country) => country === "world" || Object.hasOwn(gdeltCountryMap, country);
const MAX_REGIONS = 10;

/**
 * Normalise a "countries" list (e.g. "us,in,gb") for the multi-region feed:
 * lowercase, de-duplicated, sorted (so one cache entry serves every order),
 * 2-10 valid codes. Returns the canonical string, or null if invalid.
 */
function normalizeCountries(value) {
  if (typeof value !== "string") return null;
  const codes = [...new Set(value.toLowerCase().split(",").map((code) => code.trim()).filter(Boolean))].sort();
  if (codes.length < 2 || codes.length > MAX_REGIONS || !codes.every((code) => Object.hasOwn(gdeltCountryMap, code))) return null;
  return codes.join(",");
}
const isMultiRegion = (country) => country.includes(",");
const isValidLanguage = (language) => language === "all" || Object.hasOwn(gdeltLanguageMap, language);

function safeHttpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

const articleId = (url) => crypto.createHash("sha256").update(url).digest("hex");

// GDELT puts spaces around punctuation: "FDI rises to $9 . 6 billion , says RBI".
const tidyGdeltTitle = (title) => title.replace(/(\d) ([.,]) (?=\d)/g, "$1$2").replace(/ +([,.;:!?%])(?=\s|$)/g, "$1").trim();

// GDELT "seendate" is formatted YYYYMMDDTHHMMSSZ.
function parseGdeltDate(value) {
  const match = typeof value === "string" && value.match(/^(\d{4})(\d{2})(\d{2})T?(\d{2})(\d{2})(\d{2})/);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const date = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

// With newest-first sorting the newest articles always fall within the last
// day, so a narrow window returns the same results far faster than "3 months".
function gdeltTimespan(freshness, sort) {
  if (freshness === "any") return sort === "latest" ? "24h" : "3months";
  return freshness;
}

/** "rupee OR \"stock market\"": matches stories containing any of the keywords. */
const anyOf = (keywords) => keywords.map((word) => (/[\s-]/.test(word) ? `"${word}"` : word)).join(" OR ");

function buildGdeltQuery({ term, keywords, category, country, language }) {
  const parts = [keywords ? `(${anyOf(keywords)})` : term ? `(${term.replace(/["\\()]/g, " ")})` : `(${DEFAULT_GLOBAL_TERMS})`];
  if (category) parts.push(`(${gdeltCategoryTerms[category]})`);
  if (isMultiRegion(country)) {
    // One query for every region: GDELT ORs the sourcecountry filters.
    parts.push(`(${country.split(",").map((code) => `sourcecountry:${gdeltCountryMap[code]}`).join(" OR ")})`);
  } else if (country !== "world") {
    parts.push(`sourcecountry:${gdeltCountryMap[country]}`);
  }
  if (language !== "all") parts.push(`sourcelang:${gdeltLanguageMap[language]}`);
  return parts.join(" ");
}

// --- GDELT request queue ----------------------------------------------------

let gdeltQueue = Promise.resolve();
let lastGdeltCall = 0;
let gdeltCooldownUntil = 0;

/** Run fn after any queued GDELT calls, keeping GDELT_SPACING_MS between calls. */
function enqueueGdelt(fn) {
  const run = gdeltQueue.then(async () => {
    const wait = lastGdeltCall + GDELT_SPACING_MS - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    lastGdeltCall = Date.now();
    return fn();
  });
  gdeltQueue = run.catch(() => undefined);
  return run;
}

async function fetchGdelt(options, batchSize, { ignoreCooldown = false } = {}) {
  if (!ignoreCooldown && Date.now() < gdeltCooldownUntil) {
    const error = new Error("GDELT is cooling down after rate limiting.");
    error.code = "GDELT_COOLDOWN";
    throw error;
  }
  const response = await enqueueGdelt(() => httpClient.get("https://api.gdeltproject.org/api/v2/doc/doc", {
    params: {
      query: buildGdeltQuery(options),
      mode: "artlist",
      format: "json",
      maxrecords: batchSize,
      timespan: gdeltTimespan(options.freshness, options.sort),
      sort: { oldest: "DateAsc", relevance: "HybridRel" }[options.sort] || "DateDesc",
    },
    timeout: GDELT_TIMEOUT_MS,
    responseType: "text",
  }));
  // GDELT answers rate limiting and some errors with a plain-text 200 body.
  let data;
  try {
    data = typeof response.data === "string" ? JSON.parse(response.data) : response.data;
  } catch {
    const rateLimited = /limit requests/i.test(String(response.data));
    if (rateLimited) gdeltCooldownUntil = Date.now() + GDELT_COOLDOWN_MS;
    const error = new Error(rateLimited ? "GDELT rate limit" : "GDELT returned a non-JSON response");
    error.code = rateLimited ? "GDELT_RATE_LIMITED" : "GDELT_BAD_RESPONSE";
    throw error;
  }
  if (!Array.isArray(data?.articles)) return [];

  const seen = new Set();
  return data.articles.flatMap((article) => {
    const url = safeHttpsUrl(article.url);
    const title = typeof article.title === "string" ? tidyGdeltTitle(article.title) : "";
    const publishedAt = parseGdeltDate(article.seendate);
    if (!url || !title || !publishedAt || seen.has(url)) return [];
    seen.add(url);
    return [{
      id: articleId(url),
      title,
      description: "",
      url,
      urlToImage: safeHttpsUrl(article.socialimage),
      publishedAt: publishedAt.toISOString(),
      source: { name: article.domain || "Publisher" },
      category: options.category ? [options.category] : [],
      sourceCountry: article.sourcecountry || "",
      sourceLanguage: article.language || "",
      dateLabel: "Detected",
    }];
  });
}

/**
 * Round-robin articles across source countries, keeping each country's own
 * order, so a high-volume country (usually the US) can't fill whole pages.
 */
function interleaveByCountry(articles) {
  const groups = new Map();
  for (const article of articles) {
    const key = article.sourceCountry || "unknown";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(article);
  }
  const queues = [...groups.values()];
  const mixed = [];
  for (let index = 0; mixed.length < articles.length; index += 1) {
    for (const queue of queues) if (index < queue.length) mixed.push(queue[index]);
  }
  return mixed;
}

// --- GNews fallback (budgeted) ---------------------------------------------

const gnewsBudget = { day: "", requests: 0 };
function consumeGnewsRequest() {
  const day = new Date().toISOString().slice(0, 10);
  if (gnewsBudget.day !== day) Object.assign(gnewsBudget, { day, requests: 0 });
  if (gnewsBudget.requests >= GNEWS_DAILY_FALLBACK_LIMIT) {
    const error = new Error("Global news fallback daily limit reached.");
    error.code = "GNEWS_FALLBACK_LIMIT";
    throw error;
  }
  gnewsBudget.requests += 1;
}

async function fetchGnews({ term, category, freshness, sort, country, language }) {
  if (!process.env.GNEWS_API_KEY) return [];
  consumeGnewsRequest();
  const query = [term, category && term ? gdeltCategoryTerms[category].split(" OR ")[0] : ""].filter(Boolean).join(" ");
  const params = term
    ? { q: query, max: 10, sortby: "publishedAt", apikey: process.env.GNEWS_API_KEY }
    : { category: gnewsCategoryMap[category] || "world", max: 10, apikey: process.env.GNEWS_API_KEY };
  // GNews takes one country; a multi-region fallback asks for world headlines.
  if (country !== "world" && !isMultiRegion(country)) params.country = country;
  if (language !== "all") params.lang = language;
  const response = await httpClient.get(term ? "https://gnews.io/api/v4/search" : "https://gnews.io/api/v4/top-headlines", { params, httpsAgent: ipv4Agent });

  const hours = { "24h": 24, "7d": 168, "30d": 720 }[freshness];
  const cutoff = hours ? Date.now() - hours * 60 * 60 * 1000 : 0;
  const articles = (response.data?.articles || []).flatMap((article) => {
    const url = safeHttpsUrl(article.url);
    const title = typeof article.title === "string" ? article.title.trim() : "";
    const publishedAt = new Date(article.publishedAt);
    if (!url || !title || Number.isNaN(publishedAt.getTime()) || publishedAt.getTime() < cutoff) return [];
    return [{
      id: articleId(url),
      title,
      description: article.description || "",
      url,
      urlToImage: safeHttpsUrl(article.image),
      publishedAt: publishedAt.toISOString(),
      source: { name: article.source?.name || "Publisher" },
      category: category ? [category] : [],
      sourceCountry: article.source?.country || "",
      sourceLanguage: article.lang || "",
    }];
  });
  return articles.sort((a, b) => (sort === "oldest" ? 1 : -1) * (new Date(a.publishedAt) - new Date(b.publishedAt)));
}

// --- Descriptions -------------------------------------------------------------
// GDELT's article list has no summary, so the publisher's own meta description
// is read from each page's <head> - only for the articles actually being served,
// a few at a time, with results remembered per URL (failures too, so a broken
// site is not retried on every page view).

const DESCRIPTION_CACHE_MAX = 3000;
const DESCRIPTION_CONCURRENCY = 6;
// A page waits at most this long; slower sites finish in the background and
// show up on the next load.
const DESCRIPTION_WAIT_MS = 4000;
const descriptionCache = new Map();
const descriptionInFlight = new Map();

function describe(url) {
  if (descriptionCache.has(url)) return Promise.resolve(descriptionCache.get(url));
  if (descriptionInFlight.has(url)) return descriptionInFlight.get(url);
  const promise = fetchDescription(url)
    .then((description) => {
      if (descriptionCache.size >= DESCRIPTION_CACHE_MAX) descriptionCache.delete(descriptionCache.keys().next().value);
      descriptionCache.set(url, description);
      return description;
    })
    .finally(() => descriptionInFlight.delete(url));
  descriptionInFlight.set(url, promise);
  return promise;
}

/** Fill missing descriptions in place. Resolves true if any were added before the wait budget ran out. */
async function addDescriptions(articles) {
  const missing = articles.filter((article) => !article.description && !descriptionCache.has(article.url));
  // Apply what is already known first.
  for (const article of articles) {
    if (!article.description && descriptionCache.get(article.url)) article.description = descriptionCache.get(article.url);
  }
  if (missing.length === 0) return false;

  let added = false;
  const queue = [...missing];
  const worker = async () => {
    while (queue.length) {
      const article = queue.shift();
      const description = await describe(article.url);
      if (description && !article.description) {
        article.description = description;
        added = true;
      }
    }
  };
  const work = Promise.all(Array.from({ length: Math.min(DESCRIPTION_CONCURRENCY, missing.length) }, worker));
  await Promise.race([work, new Promise((resolve) => setTimeout(resolve, DESCRIPTION_WAIT_MS).unref())]);
  return added;
}

// --- Two-level cache with single-flight refresh ----------------------------

const memoryCache = new Map();
const inFlight = new Map();

const cacheKey = (options, batchSize) =>
  [options.term.toLowerCase(), options.category || "all", options.country, options.language, gdeltTimespan(options.freshness, options.sort), options.sort, batchSize].join("|");

async function readCache(key, { persisted = true } = {}) {
  const memory = memoryCache.get(key);
  if (memory || !persisted) return memory || null;
  const stored = await FeedCache.findOne({ key }).lean().catch(() => null);
  if (!stored) return null;
  const entry = { provider: stored.provider, articles: stored.articles, batchSize: stored.batchSize, fetchedAt: new Date(stored.fetchedAt).getTime() };
  memoryCache.set(key, entry);
  return entry;
}

function writeCache(key, entry, { persist = true } = {}) {
  if (memoryCache.size >= MEMORY_CACHE_MAX) memoryCache.delete(memoryCache.keys().next().value);
  memoryCache.set(key, entry);
  if (!persist) return;
  FeedCache.updateOne({ key }, { $set: { ...entry, fetchedAt: new Date(entry.fetchedAt) } }, { upsert: true })
    .catch((error) => logger.warn("feed_cache_persist_failed", { code: error.code || error.name || "unknown" }));
}

/**
 * Fetch fresh results for one cache key (shared by concurrent callers).
 * Only a user waiting on an empty cache may use the budgeted GNews fallback;
 * background refreshes keep serving the stale entry instead.
 */
function refresh(options, batchSize, { allowFallback = false } = {}) {
  const key = cacheKey(options, batchSize);
  const flightKey = `${key}|${allowFallback ? "fallback" : "gdelt"}`;
  if (inFlight.has(flightKey)) return inFlight.get(flightKey);
  const promise = (async () => {
    try {
      const fetched = await fetchGdelt(options, batchSize);
      const articles = isMultiRegion(options.country) ? interleaveByCountry(fetched) : fetched;
      const entry = { provider: "GDELT", articles, batchSize, fetchedAt: Date.now() };
      // An empty GDELT result is cached only if no fallback can do better.
      if (articles.length > 0 || !allowFallback || !process.env.GNEWS_API_KEY) {
        writeCache(key, entry, { persist: !options.term });
        return entry;
      }
    } catch (error) {
      if (error.code !== "GDELT_COOLDOWN") logger.warn("gdelt_failed", { code: error.response?.status || error.code || error.name || "unknown" });
      if (error.response?.status === 429) gdeltCooldownUntil = Date.now() + GDELT_COOLDOWN_MS;
      if (!allowFallback || !process.env.GNEWS_API_KEY) throw error;
    }
    const fallback = await fetchGnews(options);
    const entry = { provider: "GNews", articles: fallback, batchSize, fetchedAt: Date.now() };
    writeCache(key, entry, { persist: !options.term });
    return entry;
  })().finally(() => inFlight.delete(flightKey));
  inFlight.set(flightKey, promise);
  return promise;
}

/**
 * Return one page of the global feed. Serves cached results immediately
 * (refreshing stale ones in the background) and only blocks on the provider
 * for a cold cache, or when the user asked to refresh (forceRefresh).
 */
async function getGlobalFeedPage(options, page, limit, { forceRefresh = false } = {}) {
  const needed = page * limit;
  // A multi-region feed needs the large batch up front to have enough of each region to mix.
  const batchSize = needed <= SMALL_BATCH && !isMultiRegion(options.country) ? SMALL_BATCH : LARGE_BATCH;

  // A larger cached batch can also answer small-batch pages.
  // Search results are memory-only (see writeCache), so skip the database lookup for them.
  const persisted = !options.term;
  let entry = batchSize === SMALL_BATCH ? (await readCache(cacheKey(options, LARGE_BATCH), { persisted })) : null;
  if (!entry || Date.now() - entry.fetchedAt > STALE_MS) entry = await readCache(cacheKey(options, batchSize), { persisted });

  const age = entry ? Date.now() - entry.fetchedAt : Infinity;
  if (!entry || age > STALE_MS) {
    entry = await refresh(options, batchSize, { allowFallback: true });
  } else if (forceRefresh && age > MIN_REFRESH_MS) {
    // Wait for new results, but keep the cached feed if GDELT is busy.
    entry = await refresh(options, entry.batchSize).catch(() => entry);
  } else if (age > (entry.provider === "GNews" ? FALLBACK_FRESH_MS : FRESH_MS)) {
    refresh(options, entry.batchSize).catch(() => undefined);
  }

  const offset = (page - 1) * limit;
  const pageArticles = entry.articles.slice(offset, offset + limit);
  const described = entry.provider === "GDELT" && (await addDescriptions(pageArticles));
  // Under "All", GDELT gives no topic; tag each story from its headline and summary.
  if (!options.category) {
    for (const article of pageArticles) {
      if (article.category.length === 0 || article.category[0] === "general") {
        // "general" when no topic is clear, matching the saved feeds' default.
        article.category = [inferCategory(article.title, article.description) || "general"];
      }
    }
  }
  if (described && !options.term) {
    // Save the summaries with the cached feed so a restart doesn't refetch them.
    writeCache(cacheKey(options, entry.batchSize), entry);
  }
  // Copies, so background description fetches can't change a response mid-send.
  const articles = pageArticles.map((article) => ({ ...article }));
  // A full batch smaller than the maximum means more articles can be loaded.
  const hasMore = offset + limit < entry.articles.length || (entry.provider === "GDELT" && entry.articles.length >= entry.batchSize && entry.batchSize < LARGE_BATCH);
  return {
    provider: entry.provider,
    articles,
    hasMore,
    totalArticles: entry.articles.length,
    totalIsEstimate: hasMore && offset + limit >= entry.articles.length,
    fetchedAt: new Date(entry.fetchedAt).toISOString(),
  };
}

// --- Live search for AI reports ----------------------------------------------

const LIVE_SEARCH_BATCH = 50;
// GDELT often refuses requests when it is busy and accepts the same one shortly
// after, so a report keeps asking (one spaced request at a time) for this long.
const LIVE_SEARCH_WAIT_MS = 70000;
const GDELT_RETRY_MIN_MS = 15000;

async function searchGdeltPatiently(options) {
  const deadline = Date.now() + LIVE_SEARCH_WAIT_MS;
  for (;;) {
    try {
      return await fetchGdelt(options, LIVE_SEARCH_BATCH, { ignoreCooldown: true });
    } catch (error) {
      const busy = error.response?.status === 429 || error.response?.status >= 500 || ["GDELT_RATE_LIMITED", "ECONNRESET"].includes(error.code);
      if (!busy || deadline - Date.now() < GDELT_RETRY_MIN_MS) throw error;
    }
  }
}

/** Stories containing a keyword, from one country ("world" for any), in feeds GDELT gave us earlier. */
function matchCachedStories(articles, { keywords, country }) {
  const pattern = new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:${keywords.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![\\p{L}\\p{N}])`, "iu");
  return articles.filter((article) =>
    pattern.test(`${article.title} ${article.description || ""}`)
    && (country === "world" || (article.sourceCountry || "").replace(/\s+/g, "").toLowerCase() === gdeltCountryMap[country]));
}

/** GDELT stories for a report: a live search, or the feeds saved in the last day when GDELT stays busy. */
async function searchGdeltForReport(options) {
  try {
    return await searchGdeltPatiently(options);
  } catch (error) {
    const feeds = await FeedCache.find({ provider: "GDELT", key: { $regex: `\\|${options.language}\\|` } })
      .select("articles").sort({ fetchedAt: -1 }).limit(10).lean().catch(() => []);
    const matches = matchCachedStories(feeds.flatMap((feed) => feed.articles), options).slice(0, LIVE_SEARCH_BATCH);
    if (matches.length === 0) throw error;
    logger.info("live_search_used_saved_feeds", { matches: matches.length });
    return matches;
  }
}

/**
 * Current stories matching any of the keywords, from GDELT and GNews together.
 * A provider that is busy or down is skipped. Each story carries `foundVia`.
 */
async function searchLiveNews({ keywords, country = "world", language = "en" }) {
  const options = { keywords, country, language, freshness: "3d", sort: "relevance" };
  const attempt = async (provider, fetchStories) => {
    let timer;
    const timeout = new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error("Live search timed out."), { code: "TIMEOUT" })), LIVE_SEARCH_WAIT_MS + 5000);
    });
    try {
      const stories = await Promise.race([fetchStories(), timeout]);
      return stories.map((story) => ({ ...story, foundVia: provider }));
    } catch (error) {
      const code = error.response?.status || error.code || error.name || "unknown";
      logger.warn("live_search_failed", { provider, code });
      return [];
    } finally {
      clearTimeout(timer);
    }
  };
  const [gdelt, gnews] = await Promise.all([
    attempt("GDELT", () => searchGdeltForReport(options)),
    attempt("GNews", () => fetchGnews({ ...options, term: anyOf(keywords), freshness: "7d", sort: "latest" })),
  ]);
  // Alternate, so a cut-off list still holds both.
  return Array.from({ length: Math.max(gdelt.length, gnews.length) }, (_, index) => [gnews[index], gdelt[index]]).flat().filter(Boolean);
}

module.exports = { searchLiveNews, matchCachedStories, tidyGdeltTitle, buildGdeltQuery, getGlobalFeedPage, isValidCountry, isValidLanguage, normalizeCountries, interleaveByCountry, gdeltTimespan, parseGdeltDate };
