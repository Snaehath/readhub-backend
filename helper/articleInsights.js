const crypto = require("node:crypto");
const mongoose = require("mongoose");
const News = require("../models/news");
const NewsIn = require("../models/newsIn");
const ArticleInsight = require("../models/articleInsight");
const { agenticChat, parseJsonObject } = require("../models/aiClient");
const { loadArticleText } = require("./articleText");
const { WRITER_SYSTEM_PROMPT, buildArticlePrompt, buildForecastPrompt } = require("./aiPrompts");
const logger = require("./logger");

// Time budgets for one interactive request. The AI itself usually answers in
// ~2s; these caps bound the slow paths (publisher fetch, provider failover).
const ARTICLE_FETCH_BUDGET_MS = 8000;
const PROVIDER_TIMEOUT_MS = 12000;
const TOTAL_BUDGET_MS = 30000;
// Below this much article text the analysis is labelled as headline-based.
const MIN_FULL_TEXT_CHARS = 600;

const isHttpsUrl = (value) => {
  try {
    return typeof value === "string" && value.length <= 2048 && new URL(value).protocol === "https:";
  } catch {
    return false;
  }
};
const optionalText = (value, max) => value === undefined || (typeof value === "string" && value.length <= max);

/**
 * Accepts either a saved article ({ id, selectedCountry: "us" | "in" }) or a
 * live global-feed article ({ article: { title, url, ... } }) that is not stored.
 */
function readArticleSelection(selection) {
  if (!selection || typeof selection !== "object") return null;
  if (mongoose.isValidObjectId(selection.id) && ["us", "in"].includes(selection.selectedCountry)) {
    return { kind: "saved", id: String(selection.id), region: selection.selectedCountry };
  }
  const article = selection.article;
  if (
    article && typeof article === "object" && typeof article.title === "string" && article.title.trim()
    && article.title.length <= 400 && isHttpsUrl(article.url) && optionalText(article.description, 2000)
    && optionalText(article.sourceName, 200) && optionalText(article.publishedAt, 40)
  ) {
    return { kind: "global", article: { ...article, title: article.title.trim() } };
  }
  return null;
}

const cacheKey = (mode, selection) => {
  const ref = selection.kind === "saved" ? `${selection.region}:${selection.id}` : selection.article.url;
  return crypto.createHash("sha256").update(`${mode}|${ref}`).digest("hex");
};

/** Load the article with the best available text, within the fetch budget. */
async function resolveArticle(selection, signal) {
  const fetchSignal = AbortSignal.any([signal, AbortSignal.timeout(ARTICLE_FETCH_BUDGET_MS)]);
  if (selection.kind === "saved") {
    const Model = selection.region === "in" ? NewsIn : News;
    const article = await Model.findById(selection.id).lean();
    if (!article) return null;
    const content = await loadArticleText({ ...article, sourceRegion: selection.region.toUpperCase() }, fetchSignal);
    return { ...article, content };
  }
  const { title, url, description, sourceName, publishedAt } = selection.article;
  const content = await loadArticleText({ url, description, content: "" }, fetchSignal);
  return { title, url, description, publishedAt, source: { name: sourceName }, content };
}

const LIKELIHOODS = new Set(["high", "medium", "low"]);
const cleanText = (value, max) => (typeof value === "string" ? value.trim().slice(0, max) : "");
const cleanList = (value, maxItems, maxChars) =>
  (Array.isArray(value) ? value : []).map((item) => cleanText(item, maxChars)).filter(Boolean).slice(0, maxItems);

/** Validate the model's forecast JSON into the shape the UI renders. */
function normalizeForecast(raw) {
  const forecast = {
    outlook: cleanText(raw?.outlook, 800),
    timeline: (Array.isArray(raw?.timeline) ? raw.timeline : [])
      .map((step) => ({ horizon: cleanText(step?.horizon, 40), development: cleanText(step?.development, 500) }))
      .filter((step) => step.horizon && step.development)
      .slice(0, 4),
    scenarios: (Array.isArray(raw?.scenarios) ? raw.scenarios : [])
      .map((scenario) => ({
        name: cleanText(scenario?.name, 40),
        likelihood: LIKELIHOODS.has(String(scenario?.likelihood).toLowerCase()) ? String(scenario.likelihood).toLowerCase() : "medium",
        summary: cleanText(scenario?.summary, 700),
        drivers: cleanList(scenario?.drivers, 4, 120),
      }))
      .filter((scenario) => scenario.name && scenario.summary)
      .slice(0, 3),
    signals: cleanList(raw?.signals, 5, 240),
    assumptions: cleanList(raw?.assumptions, 3, 240),
  };
  if (!forecast.outlook || forecast.scenarios.length === 0) throw new Error("The forecast provider returned an incomplete forecast.");
  return forecast;
}

/**
 * Return a cached or freshly generated insight. Throws { code: "NOT_FOUND" }
 * when a saved article no longer exists.
 */
async function getArticleInsight(mode, selection, { signal, beforeGenerate } = {}) {
  const key = cacheKey(mode, selection);
  const cached = await ArticleInsight.findOne({ key }).lean();
  if (cached) return { result: cached.result, basis: cached.basis, cached: true };

  // Cache misses cost an AI call; let the caller apply its rate limit here.
  if (beforeGenerate && !(await beforeGenerate())) return null;

  const deadline = AbortSignal.any([signal, AbortSignal.timeout(TOTAL_BUDGET_MS)]);
  const article = await resolveArticle(selection, deadline);
  if (!article) {
    const error = new Error("Article not found.");
    error.code = "NOT_FOUND";
    throw error;
  }
  const basis = (article.content || "").length >= MIN_FULL_TEXT_CHARS ? "full_text" : "summary_only";
  const options = { tools: false, system: WRITER_SYSTEM_PROMPT(), maxTokens: 2048, signal: deadline, providerTimeoutMs: PROVIDER_TIMEOUT_MS };

  let result;
  if (mode === "forecast") {
    const response = await agenticChat(buildForecastPrompt(article, { fullText: basis === "full_text" }), [], { ...options, jsonMode: true });
    result = normalizeForecast(parseJsonObject(response.text));
  } else {
    result = (await agenticChat(buildArticlePrompt(article, { fullText: basis === "full_text" }), [], options)).text.trim();
  }

  // A duplicate key just means a concurrent request cached it first.
  await ArticleInsight.create({ key, mode, basis, result }).catch((error) => {
    if (error.code !== 11000) logger.warn("article_insight_cache_failed", { code: error.code || error.name || "unknown" });
  });
  return { result, basis, cached: false };
}

module.exports = { readArticleSelection, getArticleInsight, normalizeForecast };
