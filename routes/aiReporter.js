const express = require("express");
const crypto = require("node:crypto");
const mongoose = require("mongoose");
const { requireAdmin } = require("../helper/authMiddleware");
const { adminJobLimiter } = require("../helper/rateLimit");
const { gatherSources, writeReport, toSourceRecords, uniqueStories } = require("../helper/reportWriter");
const AiNews = require("../models/aiNews");
const News = require("../models/news");
const NewsIn = require("../models/newsIn");
const User = require("../models/user");
const logger = require("../helper/logger");

const router = express.Router();

const STORY_FIELDS = "title description content url source publishedAt category";
const MIN_REPORT_SOURCES = 2;

router.post("/trigger", requireAdmin, adminJobLimiter, async (req, res) => {
  const topic = typeof req.body?.topic === "string" ? req.body.topic.trim() : "";
  if (!topic || topic.length > 200) {
    return res.status(400).json({ error: "Topic must be between 1 and 200 characters." });
  }

  try {
    const stories = await gatherSources(topic);
    if (stories.length < MIN_REPORT_SOURCES) {
      return res.status(404).json({ error: "Not enough recent news on this topic. Try a broader topic." });
    }
    const report = await writeReport(topic, stories);
    const news = await AiNews.create({
      userId: req.authUser.userId,
      topic,
      ...report,
      sources: toSourceRecords(stories),
    });
    logger.info("ai_report_published", { sources: stories.length });
    return res.status(201).json({ message: "Report published.", news });
  } catch (error) {
    logger.error("ai_report_failed", { code: error.response?.status || error.code || error.name || "unknown" });
    return res.status(500).json({ error: "Failed to write the report. Please try again." });
  }
});

// At most one public daily edition per UTC day, triggered by a scheduler that
// sends the same high-entropy secret as news ingestion.
router.post("/daily", async (req, res) => {
  const expectedSecret = Buffer.from(process.env.NEWS_INGESTION_CRON_SECRET || "");
  const suppliedSecret = Buffer.from(req.get("x-cron-secret") || "");
  if (expectedSecret.length < 32 || suppliedSecret.length !== expectedSecret.length || !crypto.timingSafeEqual(expectedSecret, suppliedSecret)) {
    return res.status(401).json({ error: "Unauthorized scheduled report request." });
  }

  const editionDate = new Date().toISOString().slice(0, 10);
  let reservation;
  try {
    const existing = await AiNews.findOne({ reportType: "daily", editionDate });
    if (existing?.isCompleted) {
      return res.status(200).json({ message: "Today's AI report is already published.", news: existing, alreadyPublished: true });
    }
    if (existing && Date.now() - new Date(existing.createdAt).getTime() < 30 * 60 * 1000) {
      return res.status(202).json({ message: "Today's AI report is already being written." });
    }
    if (existing) await AiNews.deleteOne({ _id: existing._id, isCompleted: false });

    const author = await User.findOne({ role: "admin" }).select("_id").lean();
    if (!author) return res.status(503).json({ error: "An admin account is required to publish the daily report." });

    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const recent = (Model, sourceRegion) => Model.find({ publishedAt: { $gte: since } })
      .sort({ publishedAt: -1 }).limit(12).select(STORY_FIELDS).lean()
      .then((stories) => stories.map((story) => ({ ...story, sourceRegion })));
    const [usStories, indiaStories] = await Promise.all([recent(News, "US"), recent(NewsIn, "IN")]);
    const stories = uniqueStories(
      [...usStories, ...indiaStories].sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt)),
      5,
    );
    if (stories.length < 3) {
      return res.status(422).json({ error: "Not enough recent source coverage to create a reliable daily report." });
    }

    // Reserve the edition first so concurrent triggers cannot both write one.
    reservation = await AiNews.create({
      userId: author._id,
      reportType: "daily",
      editionDate,
      topic: "Daily news briefing",
      title: `Daily AI briefing — ${editionDate}`,
      content: "This edition is being prepared.",
      isCompleted: false,
      sources: toSourceRecords(stories),
    });

    const report = await writeReport("recent news coverage across the US and India", stories, { daily: true });
    Object.assign(reservation, report, { isCompleted: true });
    await reservation.save();
    logger.info("daily_ai_report_published", { editionDate, sources: stories.length });
    return res.status(201).json({ message: "Daily AI report published.", news: reservation });
  } catch (error) {
    if (reservation?._id) await AiNews.deleteOne({ _id: reservation._id, isCompleted: false }).catch(() => undefined);
    if (error.code === 11000) {
      return res.status(202).json({ message: "Today's AI report is already being written." });
    }
    logger.error("daily_ai_report_failed", { editionDate, code: error.code || error.name || "unknown" });
    return res.status(500).json({ error: "Failed to publish today's AI report." });
  }
});

router.get("/all", async (req, res) => {
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), 100);
  try {
    const reports = await AiNews.aggregate([
      { $match: { isCompleted: { $ne: false } } },
      { $sort: { createdAt: -1 } },
      { $limit: limit },
      { $addFields: { wordCount: { $size: { $split: [{ $trim: { input: { $ifNull: ["$content", ""] } } }, " "] } } } },
      { $project: { content: 0, researchData: 0, userId: 0 } },
    ]);
    res.set("Cache-Control", "public, max-age=0, s-maxage=60, stale-while-revalidate=300");
    return res.json({ news: reports });
  } catch (_error) {
    return res.status(500).json({ error: "Failed to fetch reports." });
  }
});

router.get("/:id", async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: "Report not found." });
  try {
    const report = await AiNews.findOne({ _id: req.params.id, isCompleted: { $ne: false } }).select("-researchData -userId").lean();
    if (!report) return res.status(404).json({ error: "Report not found." });
    res.set("Cache-Control", "public, max-age=0, s-maxage=300, stale-while-revalidate=3600");
    return res.json({ news: report });
  } catch (_error) {
    return res.status(500).json({ error: "Failed to fetch the report." });
  }
});

module.exports = router;
