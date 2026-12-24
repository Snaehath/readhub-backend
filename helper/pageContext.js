const mongoose = require("mongoose");
const AiNews = require("../models/aiNews");

// What the reader has on screen when they ask the assistant something, so that
// "explain this" or "tell me about the third one" works. The page sends either a
// report ID (loaded from the database here) or a short list of visible items.

const MAX_ITEMS = 24;
const REPORT_CHARS = 12000;

const text = (value, max) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");

const httpUrl = (value) => {
  try {
    return typeof value === "string" && value.length <= 2048 && /^https?:$/.test(new URL(value).protocol) ? value : "";
  } catch {
    return "";
  }
};

/** Validate the page sent by the client; null when there is nothing usable. */
function readPage(page) {
  if (!page || typeof page !== "object") return null;
  if (page.type === "report") {
    return typeof page.id === "string" && mongoose.isValidObjectId(page.id) ? { type: "report", id: page.id } : null;
  }
  if (page.type !== "list" || !Array.isArray(page.items)) return null;
  const items = page.items.slice(0, MAX_ITEMS).flatMap((item) => {
    const title = text(item?.title, 300);
    return title
      ? [{ title, by: text(item.by, 200), url: httpUrl(item.url), publishedAt: text(item.publishedAt, 40).slice(0, 10), summary: text(item.summary, 240) }]
      : [];
  });
  return items.length ? { type: "list", label: text(page.label, 120) || "Current page", items } : null;
}

/**
 * Turn a validated page into { label, about, evidence }: `about` goes to the model
 * as is, and `evidence` holds the page's linked stories, citable by number. List
 * items keep their position as their number, so "the third one" is [3].
 */
async function loadPage(page) {
  if (!page) return null;
  if (page.type === "report") {
    const report = await AiNews.findOne({ _id: page.id, isCompleted: { $ne: false } }).select("title summary content sources createdAt").lean();
    if (!report) return null;
    return {
      label: report.title,
      about: {
        kind: "ReadHub AI report the reader has open; its [n] markers refer to the evidence with that citationNumber",
        title: report.title,
        published: report.createdAt?.toISOString().slice(0, 10),
        summary: report.summary || "",
        content: report.content.slice(0, REPORT_CHARS),
      },
      evidence: (report.sources || []).flatMap((source, index) => (httpUrl(source.url)
        ? [{ citationNumber: source.citationNumber || index + 1, onPage: true, kind: "news", title: source.title || "Source article", publisher: source.sourceName || "Publisher", url: source.url, text: "" }]
        : [])),
    };
  }
  const numbered = page.items.map((item, index) => ({ position: index + 1, ...item }));
  return {
    label: page.label,
    about: {
      kind: "list on the reader's screen, in order; evidence with onPage=true is part of it, and its citationNumber is its position",
      title: page.label,
      items: numbered.filter((item) => !item.url).map(({ position, title, by, summary }) => ({ position, title, by, summary })),
    },
    evidence: numbered.filter((item) => item.url).map(({ position, title, by, url, publishedAt, summary }) => ({
      citationNumber: position, onPage: true, kind: "news", title, publisher: by || "Unknown publisher", url, publishedAt, text: summary,
    })),
  };
}

/** Add tool results to the evidence, keeping citation numbers stable and the fullest text of each story. */
function addEvidence(evidence, records) {
  for (const record of records) {
    const known = record.url && evidence.find((item) => item.url === record.url);
    if (known) {
      if ((record.text || "").length > known.text.length) known.text = record.text;
      continue;
    }
    const next = evidence.reduce((highest, item) => Math.max(highest, item.citationNumber), 0) + 1;
    evidence.push({ citationNumber: next, ...record });
  }
}

/** Sources worth showing: everything the tools found, plus page items the answer cites. */
function citedEvidence(evidence, reply) {
  const cited = new Set([...reply.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)].flatMap((match) => match[1].split(",").map(Number)));
  return evidence.filter((item) => item.url && (!item.onPage || cited.has(item.citationNumber)));
}

module.exports = { readPage, loadPage, addEvidence, citedEvidence };
