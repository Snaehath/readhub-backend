const mongoose = require("mongoose");

// Persisted global-feed results so a restart (or a sleeping free-tier host)
// can serve the last good feed immediately instead of waiting on GDELT.
const FeedCacheSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  provider: { type: String, required: true },
  articles: { type: [mongoose.Schema.Types.Mixed], default: [] },
  // Number of articles requested from the provider; a full batch means more may exist.
  batchSize: { type: Number, required: true },
  fetchedAt: { type: Date, default: Date.now, expires: 24 * 60 * 60 },
});

module.exports = mongoose.models.FeedCache || mongoose.model("FeedCache", FeedCacheSchema);
