const News = require("../models/news");
const NewsIn = require("../models/newsIn");
const { scrapeUrl } = require("./scraperAgent");
const logger = require("./logger");

// NewsAPI/GNews truncate `content` (e.g. "... [+2345 chars]"); only treat stored
// text as complete when it is long and not one of those stubs.
const isCompleteText = (text) =>
  typeof text === "string" && text.length >= 800 && !/\[\+\d+ chars\]\s*$/.test(text) && !text.startsWith("[Content unavailable");

/**
 * Return the best available full text for a saved article. Scrapes the publisher
 * only when the stored text is a stub, and caches a successful scrape.
 */
async function loadArticleText(article, signal) {
  if (isCompleteText(article.content)) return article.content;

  const scraped = article.url ? await scrapeUrl(article.url, signal) : "";
  if (scraped.length >= 400) {
    if (article._id && article.sourceRegion) {
      const Model = article.sourceRegion === "IN" ? NewsIn : News;
      Model.updateOne({ _id: article._id }, { $set: { content: scraped } }).catch((error) => {
        logger.warn("article_text_cache_failed", { code: error.code || error.name || "unknown" });
      });
    }
    return scraped;
  }
  return [article.description, article.content].filter(Boolean).join("\n").replace(/\s*\[\+\d+ chars\]\s*$/, "");
}

module.exports = { loadArticleText, isCompleteText };
