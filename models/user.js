const mongoose = require("mongoose");

const ChatMessageSchema = new mongoose.Schema({
  sender: { type: String, enum: ["user", "bot"], required: true },
  message: { type: String },
  latency: { type: String },
  sources: [{ type: Object }],
  events: [{ type: Object }],
  // Legacy field from earlier chat versions; still read by the UI for old messages.
  thoughts: { type: [String], default: undefined },
  feedback: { type: String, enum: ["helpful", "not_helpful"], default: undefined },
  createdAt: { type: Date, default: Date.now },
});

const ChatSessionSchema = new mongoose.Schema({
  sessionId: { type: String, required: true },
  title: { type: String, default: "New conversation" },
  messages: [ChatMessageSchema],
  updatedAt: { type: Date, default: Date.now },
}, { _id: false });

const UserSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, unique: true },
    username: { type: String },
    passwordhash: { type: String, required: true },
    avatar: { type: String },
    likes_us: [{ type: mongoose.Schema.Types.ObjectId, ref: "News" }],
    likes_in: [{ type: mongoose.Schema.Types.ObjectId, ref: "NewsIn" }],
    bookmarks_us: [{ type: mongoose.Schema.Types.ObjectId, ref: "News" }],
    bookmarks_in: [{ type: mongoose.Schema.Types.ObjectId, ref: "NewsIn" }],
    role: { type: String, enum: ["user", "admin"], default: "user" },
    // News personalisation. `onboarded` records that the user saw (or skipped)
    // the first-run preferences prompt, so it is shown only once.
    preferences: {
      language: { type: String, default: "en" },
      regions: { type: [String], default: ["world"] },
      onboarded: { type: Boolean, default: false },
    },
    // Chat sessions are capped by the chat route (sessions and messages per session).
    sessions: [ChatSessionSchema],
  },
  { timestamps: true },
);

module.exports = mongoose.models.User || mongoose.model("User", UserSchema);
