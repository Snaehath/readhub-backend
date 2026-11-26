// One-off maintenance job: fill in full article text for the newest saved
// articles whose stored content is missing or a provider stub.
// Usage: npm run scrape:content
require("dotenv").config();
const mongoose = require("mongoose");
const News = require("./models/news");
const NewsIn = require("./models/newsIn");
const { scrapeUrl } = require("./helper/scraperAgent");
const { isCompleteText } = require("./helper/articleText");
const logger = require("./helper/logger");

const BATCH_SIZE = 25;
const DELAY_MS = 1000;

async function scrapeCollection(Model) {
  const candidates = await Model.find().sort({ publishedAt: -1 }).limit(BATCH_SIZE * 2).select("url content").lean();
  const pending = candidates.filter((article) => article.url && !isCompleteText(article.content)).slice(0, BATCH_SIZE);
  let saved = 0;
  for (const article of pending) {
    const text = await scrapeUrl(article.url);
    if (text.length >= 400) {
      await Model.updateOne({ _id: article._id }, { $set: { content: text } });
      saved += 1;
    }
    await new Promise((resolve) => setTimeout(resolve, DELAY_MS));
  }
  logger.info("content_scrape_complete", { collection: Model.modelName, attempted: pending.length, saved });
}

async function main() {
  await mongoose.connect(process.env.MONGO_URI);
  try {
    for (const Model of [News, NewsIn]) await scrapeCollection(Model);
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  logger.error("content_scrape_failed", { code: error.code || error.name || "unknown" });
  process.exitCode = 1;
});
