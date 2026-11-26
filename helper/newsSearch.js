const News = require("../models/news");
const NewsIn = require("../models/newsIn");
const logger = require("./logger");

// Words that carry no topical signal. Without this filter a query such as
// "what is the biggest story today" matches almost every article.
const STOPWORDS = new Set(`
a about after all also an and any are around as at be been before being biggest but by can could did do does
for from get give good great had has have how i important in into is it its just latest let like me more most
my new news now of on one or our out over please right say should so some story stories tell than that the
their them then there these they this those to today todays top headlines trending update updates very via was
we week were what whats when where which while who why will with world would you your yesterday recent current
happening going big main major key brief briefing summary summarize seconds minute minutes
`.trim().split(/\s+/));

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function extractTerms(query) {
  const terms = String(query || "")
    .toLowerCase()
    .replace(/['’]s\b/g, "")
    .match(/[\p{L}\p{N}]{2,}/gu) || [];
  return [...new Set(terms.filter((term) => !STOPWORDS.has(term) && (term.length > 2 || /\d/.test(term))))].slice(0, 8);
}

function scoreArticle(article, termRegexes) {
  const title = article.title || "";
  const description = article.description || "";
  const body = (article.content || "").slice(0, 5000);
  let score = 0;
  for (const regex of termRegexes) {
    if (regex.test(title)) score += 3;
    if (regex.test(description)) score += 2;
    if (regex.test(body)) score += 1;
    if ((article.category || []).some((category) => regex.test(category))) score += 1;
  }
  return score;
}

const SEARCH_FIELDS = "title description content url source publishedAt category";

async function searchRegion(Model, terms, sourceRegion) {
  if (terms.length === 0) {
    const latest = await Model.find().select(SEARCH_FIELDS).sort({ publishedAt: -1 }).limit(10).lean();
    return latest.map((article) => ({ ...article, sourceRegion, score: 0 }));
  }
  const pattern = { $regex: terms.map(escapeRegex).join("|"), $options: "i" };
  const candidates = await Model.find({
    $or: [{ title: pattern }, { description: pattern }, { content: pattern }, { category: pattern }],
  })
    .select(SEARCH_FIELDS)
    .sort({ publishedAt: -1 })
    .limit(40)
    .lean();
  // Match at a word start so "art" does not score "smartphone" (Unicode-aware).
  const termRegexes = terms.map((term) => new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRegex(term)}`, "iu"));
  return candidates.map((article) => ({ ...article, sourceRegion, score: scoreArticle(article, termRegexes) }));
}

/**
 * Keyword search across saved US and India news, ranked by relevance then recency.
 * Queries with no topical keywords (e.g. "top headlines") return the latest stories.
 */
async function searchNewsContext(userQuery, requestedLimit = 5) {
  const limit = Number.isInteger(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 8)) : 5;
  const terms = extractTerms(typeof userQuery === "string" ? userQuery.slice(0, 200) : "");

  try {
    const results = (await Promise.all([
      searchRegion(News, terms, "US"),
      searchRegion(NewsIn, terms, "IN"),
    ])).flat();

    const seenUrls = new Set();
    return results
      .filter((article) => article.score > 0 || terms.length === 0)
      .sort((a, b) => b.score - a.score || new Date(b.publishedAt) - new Date(a.publishedAt))
      .filter((article) => !article.url || (!seenUrls.has(article.url) && seenUrls.add(article.url)))
      .slice(0, limit)
      .map(({ score: _score, ...article }) => article);
  } catch (error) {
    logger.error("news_search_failed", { code: error.code || error.name || "unknown" });
    return [];
  }
}

module.exports = { searchNewsContext, extractTerms };
