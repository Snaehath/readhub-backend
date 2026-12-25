const express = require("express");
const crypto = require("node:crypto");
const mongoose = require("mongoose");
const { currentPreferences } = require("../helper/chatActions");
const { runResearchAgent } = require("../helper/researchAgent");
const { readArticleSelection, getArticleInsight } = require("../helper/articleInsights");
const { readPage, loadPage } = require("../helper/pageContext");
const AgentEventPipeline = require("../helper/eventPipeline");
const User = require("../models/user");
const logger = require("../helper/logger");
const { requireAuth } = require("../helper/authMiddleware");
const { chatLimiter, aiLimiter } = require("../helper/rateLimit");

const router = express.Router();
router.use(requireAuth);

const MAX_SESSIONS = 30;
const MAX_MESSAGES_PER_SESSION = 60;
const HISTORY_FOR_MODEL = 10;

const isSessionId = (value) => typeof value === "string" && value.length > 0 && value.length <= 100;

router.post("/chat-stream", chatLimiter, async (req, res) => {
  const { userMessage, sessionId, regenerate, page: rawPage } = req.body || {};
  if (typeof userMessage !== "string" || !userMessage.trim() || userMessage.length > 4000) {
    return res.status(400).json({ error: "A message between 1 and 4000 characters is required." });
  }
  if (sessionId !== undefined && sessionId !== "" && !isSessionId(sessionId)) {
    return res.status(400).json({ error: "Invalid session ID." });
  }

  const userId = req.authUser.userId;
  const activeSessionId = sessionId || crypto.randomUUID();
  let storedMessages = [];
  let sessionExists = false;
  let preferences;
  try {
    const found = await User.findOne({ _id: userId, "sessions.sessionId": activeSessionId }, { "sessions.$": 1, preferences: 1 }).lean();
    if (found) {
      sessionExists = true;
      storedMessages = found.sessions[0].messages || [];
      preferences = found.preferences;
    } else {
      const user = await User.findById(userId).select("preferences").lean();
      if (!user) return res.status(401).json({ error: "Authenticated user no longer exists." });
      preferences = user.preferences;
    }
  } catch (_error) {
    return res.status(500).json({ error: "Unable to load the conversation." });
  }

  // Regenerating replaces the last exchange instead of appending a duplicate.
  const last = storedMessages.slice(-2);
  const replacesLast = regenerate === true && last.length === 2 && last[0].sender === "user" && last[0].message === userMessage;
  const baseMessages = replacesLast ? storedMessages.slice(0, -2) : storedMessages;

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  const pipeline = new AgentEventPipeline(res);
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
    pipeline.close();
  });
  pipeline.startHeartbeat();
  const startTime = Date.now();

  try {
    // The page only adds context, so the chat goes on without it if it can't be loaded.
    const page = await loadPage(readPage(rawPage)).catch(() => null);
    const { reply, evidence, events } = await runResearchAgent({
      userMessage,
      history: baseMessages.slice(-HISTORY_FOR_MODEL),
      page,
      reader: { userId, preferences: currentPreferences(preferences) },
      pipeline,
      signal: controller.signal,
    });
    const latency = ((Date.now() - startTime) / 1000).toFixed(1);
    const sources = evidence.map(({ citationNumber, title, publisher, url }) => ({ citationNumber, title, publisher, url }));
    const botMessageId = new mongoose.Types.ObjectId();
    const now = new Date();
    const newMessages = [
      { sender: "user", message: userMessage, createdAt: now },
      { _id: botMessageId, sender: "bot", message: reply, latency, sources, events, createdAt: now },
    ];

    if (sessionExists) {
      await User.updateOne(
        { _id: userId, "sessions.sessionId": activeSessionId },
        {
          $set: {
            "sessions.$.messages": [...baseMessages, ...newMessages].slice(-MAX_MESSAGES_PER_SESSION),
            "sessions.$.updatedAt": now,
          },
        },
      );
    } else {
      const title = userMessage.trim().replace(/\s+/g, " ").slice(0, 60);
      await User.updateOne(
        { _id: userId },
        { $push: { sessions: { $each: [{ sessionId: activeSessionId, title, messages: newMessages, updatedAt: now }], $slice: -MAX_SESSIONS } } },
      );
    }

    pipeline.emit("final", "Response ready", {
      reply,
      latency,
      sources,
      events,
      sessionId: activeSessionId,
      messageId: botMessageId.toString(),
    });
  } catch (error) {
    if (!controller.signal.aborted) {
      logger.error("chat_stream_failed", { code: error.response?.status || error.code || error.name || "unknown" });
      pipeline.emit("error", "The assistant could not finish this answer. Please try again.");
    }
  } finally {
    pipeline.close();
  }
});

router.post("/feedback", async (req, res) => {
  const { sessionId, messageId, rating } = req.body || {};
  if (!isSessionId(sessionId) || !mongoose.isValidObjectId(messageId) || !["helpful", "not_helpful"].includes(rating)) {
    return res.status(400).json({ error: "Valid response feedback is required." });
  }
  try {
    const result = await User.updateOne(
      { _id: req.authUser.userId },
      { $set: { "sessions.$[session].messages.$[message].feedback": rating } },
      {
        arrayFilters: [
          { "session.sessionId": sessionId },
          { "message._id": new mongoose.Types.ObjectId(messageId), "message.sender": "bot" },
        ],
      },
    );
    if (result.matchedCount === 0) return res.status(404).json({ error: "Chat response not found." });
    return res.status(204).end();
  } catch (_error) {
    return res.status(500).json({ error: "Unable to save feedback." });
  }
});

// Session list without message bodies.
router.get("/history", async (req, res) => {
  try {
    const [result] = await User.aggregate([
      { $match: { _id: new mongoose.Types.ObjectId(req.authUser.userId) } },
      {
        $project: {
          sessions: {
            $map: {
              input: "$sessions",
              as: "session",
              in: {
                sessionId: "$$session.sessionId",
                title: "$$session.title",
                updatedAt: "$$session.updatedAt",
                messageCount: { $size: { $ifNull: ["$$session.messages", []] } },
              },
            },
          },
        },
      },
    ]);
    const sessions = (result?.sessions || []).sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
    return res.json({ sessions });
  } catch (_error) {
    return res.status(500).json({ error: "Failed to fetch session history." });
  }
});

router.get("/history/:sessionId", async (req, res) => {
  if (!isSessionId(req.params.sessionId)) return res.status(400).json({ error: "Invalid session ID." });
  try {
    const found = await User.findOne(
      { _id: req.authUser.userId, "sessions.sessionId": req.params.sessionId },
      { "sessions.$": 1 },
    ).lean();
    return res.json({ history: found?.sessions[0]?.messages || [] });
  } catch (_error) {
    return res.status(500).json({ error: "Failed to fetch session details." });
  }
});

router.delete("/history/:sessionId", async (req, res) => {
  if (!isSessionId(req.params.sessionId)) return res.status(400).json({ error: "Invalid session ID." });
  try {
    await User.updateOne({ _id: req.authUser.userId }, { $pull: { sessions: { sessionId: req.params.sessionId } } });
    return res.status(204).end();
  } catch (_error) {
    return res.status(500).json({ error: "Failed to delete session." });
  }
});

router.delete("/history", async (req, res) => {
  try {
    await User.updateOne({ _id: req.authUser.userId }, { $set: { sessions: [] } });
    return res.status(204).end();
  } catch (_error) {
    return res.status(500).json({ error: "Failed to clear sessions." });
  }
});

/** Run an express-rate-limit middleware inline; resolves false if it already sent a 429. */
const passesLimiter = (limiter, req, res) =>
  new Promise((resolve, reject) => {
    let passed = false;
    Promise.resolve(limiter(req, res, () => {
      passed = true;
    })).then(() => resolve(passed), reject);
  });

// Ask AI (mode "explain") and Forecast share one flow: cached per article for
// 24h, rate-limited only on cache misses, cancelled if the client disconnects.
const articleInsightHandler = (mode) => async (req, res) => {
  const selection = readArticleSelection(req.body?.userMessage);
  if (!selection) return res.status(400).json({ error: "A valid article selection is required." });

  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });
  try {
    const insight = await getArticleInsight(mode, selection, {
      signal: controller.signal,
      beforeGenerate: () => passesLimiter(aiLimiter, req, res),
    });
    if (!insight) return undefined; // rate limiter already responded
    return res.json(mode === "forecast"
      ? { forecast: insight.result, basis: insight.basis, cached: insight.cached }
      : { reply: insight.result, basis: insight.basis, cached: insight.cached });
  } catch (error) {
    if (controller.signal.aborted) return undefined;
    if (error.code === "NOT_FOUND") return res.status(404).json({ error: "Article not found." });
    const timedOut = error.name === "TimeoutError" || error.name === "AbortError";
    logger.error(`${mode}_failed`, { code: error.response?.status || error.status || error.code || error.name || "unknown" });
    return res.status(timedOut ? 504 : 502).json({
      error: timedOut ? "The AI took too long to respond. Please try again." : "AI analysis is temporarily unavailable. Please try again.",
    });
  }
};

router.post("/chat", articleInsightHandler("explain"));
router.post("/futureNews", articleInsightHandler("forecast"));

module.exports = router;
