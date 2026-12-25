const { agenticJson } = require("./aiClient");
const { loadArticleText } = require("./articleText");
const { searchLiveNews, isValidCountry } = require("./globalNews");
const { inferCategory } = require("./newsCategory");
const { searchNewsContext, extractTerms } = require("./newsSearch");
const { choosePersona, toByline } = require("./reporterPersonas");
const { WRITER_SYSTEM_PROMPT, buildPlanPrompt, buildSelectionPrompt, buildReporterPrompt } = require("./aiPrompts");
const logger = require("./logger");

const SOURCE_TEXT_CHARS = 2000;
// Below this a source is little more than a headline.
const MIN_SOURCE_TEXT = 300;
const MAX_SOURCES = 6;
// A few spares, because some publishers block reading the full article.
const MAX_PICKS = 10;
const MAX_LIVE_CANDIDATES = 30;
const MAX_KEYWORDS = 6;
const SAVED_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

const isText = (value) => typeof value === "string" && value.trim().length > 0;

function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** Usable stories only, without repeated links or syndicated copies of the same headline. */
function uniqueStories(stories, limit) {
  const seen = new Set();
  return stories.filter((story) => {
    if (!story.title || !isHttpUrl(story.url)) return false;
    const headline = story.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    if (seen.has(story.url) || seen.has(headline)) return false;
    seen.add(story.url).add(headline);
    return true;
  }).slice(0, limit);
}

const toSourceRecords = (stories) => stories.map((story, index) => ({
  citationNumber: index + 1,
  title: story.title,
  url: story.url,
  sourceName: story.source?.name || "Unknown publisher",
  category: story.category?.[0] || "News",
  publishedAt: story.publishedAt,
  foundVia: story.foundVia || "Saved news",
}));

/** Keep only search words the news providers accept. */
function cleanKeywords(values) {
  const words = (Array.isArray(values) ? values : [])
    .filter(isText)
    .map((value) => value.replace(/[^\p{L}\p{N}\s-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 40))
    .filter((value) => value.length >= 3);
  return [...new Set(words)].slice(0, MAX_KEYWORDS);
}

/** Turn a topic ("Indian finance and economy") into search words and a country. */
async function planResearch(topic) {
  try {
    const plan = await agenticJson(buildPlanPrompt(topic), {
      system: WRITER_SYSTEM_PROMPT(),
      validate: (value) => cleanKeywords(value.keywords).length > 0,
    });
    const country = isText(plan.country) ? plan.country.trim().toLowerCase() : "world";
    return { keywords: cleanKeywords(plan.keywords), country: isValidCountry(country) ? country : "world" };
  } catch (error) {
    logger.warn("report_plan_failed", { code: error.code || error.name || "unknown" });
    return { keywords: cleanKeywords(extractTerms(topic)), country: "world" };
  }
}

/** Let the model drop off-topic matches; keyword search alone lets too many through. */
async function pickRelevant(topic, candidates) {
  try {
    const { picks } = await agenticJson(buildSelectionPrompt(topic, candidates, MAX_PICKS), {
      system: WRITER_SYSTEM_PROMPT(),
      validate: (value) => Array.isArray(value.picks),
    });
    return [...new Set(picks)].map((number) => candidates[number - 1]).filter(Boolean).slice(0, MAX_PICKS);
  } catch (error) {
    logger.warn("report_selection_failed", { code: error.code || error.name || "unknown" });
    return candidates.slice(0, MAX_PICKS);
  }
}

/**
 * Find stories for a report: live results from GDELT and GNews first, then
 * ReadHub's saved news. Returns stories with their text loaded.
 */
async function gatherSources(topic) {
  const plan = await planResearch(topic);
  const [live, saved] = await Promise.all([
    plan.keywords.length ? searchLiveNews(plan) : [],
    searchNewsContext(plan.keywords.join(" ") || topic, 8),
  ]);
  const oldest = Date.now() - SAVED_MAX_AGE_MS;
  const recentSaved = saved.filter((story) => new Date(story.publishedAt).getTime() >= oldest);
  const candidates = [
    ...uniqueStories(live, MAX_LIVE_CANDIDATES),
    ...recentSaved.map((story) => ({ ...story, foundVia: "Saved news" })),
  ];
  const unique = uniqueStories(candidates, candidates.length);
  if (unique.length === 0) return [];

  const picked = await pickRelevant(topic, unique);
  const loaded = await Promise.all(picked.map(async (story) => ({
    ...story,
    category: story.category?.length ? story.category : [inferCategory(story.title, story.description) || "general"],
    text: await loadArticleText(story),
  })));
  const readable = loaded.filter((story) => story.text.length >= MIN_SOURCE_TEXT);
  const thin = loaded.filter((story) => story.text.length < MIN_SOURCE_TEXT);
  logger.info("report_sources", { ...plan, live: live.length, saved: recentSaved.length, picked: picked.length, readable: readable.length });
  // Headline-only stories are used just to reach a workable number.
  return [...readable, ...thin.slice(0, Math.max(0, 3 - readable.length))].slice(0, MAX_SOURCES);
}

/** Up to four plain-text takeaways, or undefined when the model gave none worth showing. */
function cleanKeyPoints(values) {
  const points = (Array.isArray(values) ? values : [])
    .filter(isText)
    .map((value) => value.replace(/\s*\[\d[\d,\s]*\]/g, "").replace(/[*_`#]/g, "").replace(/^\s*[-•]\s*/, "").trim())
    .filter((value) => value.length > 0 && value.length <= 240);
  return points.length >= 2 ? [...new Set(points)].slice(0, 4) : undefined;
}

/** Write a cited report from the given stories (loading any text not loaded yet). */
async function writeReport(assignment, stories, { daily = false } = {}) {
  const persona = choosePersona(stories, { daily });
  const texts = await Promise.all(stories.map((story) => story.text ?? loadArticleText(story)));
  const sources = stories.map((story, index) => ({
    sourceNumber: index + 1,
    headline: story.title,
    publisher: story.source?.name || "Unknown publisher",
    publishedAt: story.publishedAt,
    articleText: (texts[index] || "Article text was unavailable.").slice(0, SOURCE_TEXT_CHARS),
  }));
  const generated = await agenticJson(buildReporterPrompt(assignment, sources, persona), {
    system: WRITER_SYSTEM_PROMPT(),
    validate: (value) => isText(value.title) && isText(value.content),
  });
  return {
    title: generated.title.trim().slice(0, 180),
    summary: isText(generated.summary) ? generated.summary.trim().slice(0, 1200) : "",
    keyPoints: cleanKeyPoints(generated.keyPoints),
    content: generated.content.trim().slice(0, 30000),
    researchData: JSON.stringify(sources).slice(0, 12000),
    authorName: persona.penName,
    category: persona.desk,
    persona: toByline(persona),
  };
}

module.exports = { gatherSources, writeReport, toSourceRecords, uniqueStories, cleanKeywords, cleanKeyPoints };
