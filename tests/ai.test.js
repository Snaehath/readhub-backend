const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeHistory, parseJsonObject } = require("../models/aiClient");
const { extractTerms } = require("../helper/newsSearch");
const { geminiTools, openAiTools } = require("../helper/aiTools");
const { isCompleteText } = require("../helper/articleText");
const { extractArticleText } = require("../helper/scraperAgent");

test("extractTerms drops stopwords so broad questions fall back to latest news", () => {
  assert.deepEqual(extractTerms("What is the biggest story in the world right now?"), []);
  assert.deepEqual(extractTerms("Give me todays news in 60 seconds"), ["60"]);
  assert.deepEqual(extractTerms("Any important updates from India today?"), ["india"]);
  assert.deepEqual(extractTerms("Tesla's Q3 earnings"), ["tesla", "q3", "earnings"]);
});

test("normalizeHistory produces alternating turns that start with user and end with assistant", () => {
  const history = normalizeHistory([
    { sender: "bot", message: "welcome" },
    { sender: "user", message: "a" },
    { sender: "user", message: "b" },
    { sender: "bot", message: "c" },
    { sender: "user", message: "dangling" },
    { sender: "bot", message: "   " },
  ]);
  assert.deepEqual(history, [
    { role: "user", content: "a\nb" },
    { role: "assistant", content: "c" },
  ]);
});

test("parseJsonObject tolerates fences and preambles", () => {
  assert.deepEqual(parseJsonObject('Here you go:\n```json\n{"title":"x"}\n```'), { title: "x" });
  assert.throws(() => parseJsonObject("no json"));
});

test("provider tool schemas stay in sync", () => {
  const openAiNames = openAiTools.map((tool) => tool.function.name);
  const geminiNames = geminiTools.functionDeclarations.map((tool) => tool.name);
  assert.deepEqual(openAiNames, geminiNames);
  assert.equal(geminiTools.functionDeclarations[0].parameters.type, "OBJECT");
  assert.equal(geminiTools.functionDeclarations[0].parameters.properties.query.type, "STRING");
  assert.equal(openAiTools[0].function.parameters.additionalProperties, false);
});

test("isCompleteText rejects provider stubs", () => {
  assert.equal(isCompleteText(`${"x".repeat(900)} [+2345 chars]`), false);
  assert.equal(isCompleteText("short"), false);
  assert.equal(isCompleteText("x".repeat(900)), true);
});

test("extractArticleText prefers article paragraphs over page chrome", () => {
  const paragraph = "This is a sufficiently long paragraph of real article body text for testing.";
  const html = `<html><body><nav>Home News Sports</nav><article><p>${paragraph}</p><p>${paragraph}</p><p>${paragraph}</p><p>Share</p></article><footer>Copyright</footer></body></html>`;
  const text = extractArticleText(html);
  assert.equal(text, [paragraph, paragraph, paragraph].join("\n\n"));
});

test("choosePersona matches the dominant beat and uses Dispatch for daily editions", () => {
  const { choosePersona } = require("../helper/reporterPersonas");
  assert.equal(choosePersona([{ category: ["business"] }, { category: ["business", "technology"] }]).penName, "Ledger");
  assert.equal(choosePersona([{ category: ["science"] }]).penName, "Orbit");
  assert.equal(choosePersona([{ category: [] }]).penName, "Atlas");
  assert.equal(choosePersona([{ category: ["sports"] }], { daily: true }).penName, "Dispatch");
});

test("global feed helpers narrow GDELT windows and parse its dates", () => {
  const { gdeltTimespan, parseGdeltDate } = require("../helper/globalNews");
  assert.equal(gdeltTimespan("any", "latest"), "24h");
  assert.equal(gdeltTimespan("any", "oldest"), "3months");
  assert.equal(gdeltTimespan("7d", "latest"), "7d");
  assert.equal(parseGdeltDate("20261126T101500Z").toISOString(), "2026-11-26T10:15:00.000Z");
  assert.equal(parseGdeltDate("garbage"), null);
});
