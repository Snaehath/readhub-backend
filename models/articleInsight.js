const mongoose = require("mongoose");

// Cached Ask AI / Forecast results, shared by every viewer of the same article.
// Documents expire automatically so analyses track evolving stories.
const CACHE_TTL_SECONDS = 24 * 60 * 60;

const ArticleInsightSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  mode: { type: String, enum: ["explain", "forecast"], required: true },
  basis: { type: String, enum: ["full_text", "summary_only"], required: true },
  // Markdown for "explain"; a structured object for "forecast".
  result: { type: mongoose.Schema.Types.Mixed, required: true },
  createdAt: { type: Date, default: Date.now, expires: CACHE_TTL_SECONDS },
});

module.exports = mongoose.models.ArticleInsight || mongoose.model("ArticleInsight", ArticleInsightSchema);
