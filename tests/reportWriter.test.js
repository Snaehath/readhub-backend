const test = require("node:test");
const assert = require("node:assert/strict");
const { cleanKeywords, cleanKeyPoints, uniqueStories, toSourceRecords } = require("../helper/reportWriter");
const { buildGdeltQuery, matchCachedStories, tidyGdeltTitle } = require("../helper/globalNews");

test("cleanKeywords keeps only terms the news providers accept", () => {
  assert.deepEqual(cleanKeywords(['"stock market"', "RBI", "x", 5, "RBI", "rupee (INR)"]), ["stock market", "RBI", "rupee INR"]);
  assert.deepEqual(cleanKeywords("rupee"), []);
});

test("cleanKeyPoints returns plain takeaways and skips unusable ones", () => {
  assert.deepEqual(cleanKeyPoints(["- **FDI** limit may rise to 49% [1].", "", 4, "Food inflation widened [2, 3]."]), ["FDI limit may rise to 49%.", "Food inflation widened."]);
  assert.equal(cleanKeyPoints(["Only one."]), undefined);
  assert.equal(cleanKeyPoints("text"), undefined);
});

test("buildGdeltQuery matches any keyword within one country and language", () => {
  assert.equal(
    buildGdeltQuery({ keywords: ["stock market", "rupee"], country: "in", language: "en" }),
    '("stock market" OR rupee) sourcecountry:india sourcelang:english',
  );
});

test("tidyGdeltTitle removes the spaces GDELT adds around punctuation", () => {
  assert.equal(tidyGdeltTitle("FDI rises to $9 . 6 billion , says RBI : report"), "FDI rises to $9.6 billion, says RBI: report");
  assert.equal(tidyGdeltTitle("Jobs at .NET firms"), "Jobs at .NET firms");
});

test("matchCachedStories needs a whole keyword and the right country", () => {
  const articles = [
    { title: "Rupee slides again", sourceCountry: "India" },
    { title: "Rupee slides again", sourceCountry: "Pakistan" },
    { title: "Harbinger of spring", sourceCountry: "India" },
    { title: "UK stock market closes", sourceCountry: "United Kingdom" },
  ];
  const find = (keywords, country) => matchCachedStories(articles, { keywords, country }).length;
  assert.equal(find(["rupee", "RBI"], "in"), 1);
  assert.equal(find(["rupee"], "world"), 2);
  assert.equal(find(["stock market"], "gb"), 1);
});

test("uniqueStories drops bad links, repeated links and syndicated copies", () => {
  const stories = [
    { title: "Rupee falls to new low", url: "https://a.example/1" },
    { title: "Rupee Falls to New Low!", url: "https://b.example/2" },
    { title: "Another story", url: "https://a.example/1" },
    { title: "Bad link", url: "javascript:alert(1)" },
    { title: "RBI holds rates", url: "https://c.example/3" },
  ];
  assert.deepEqual(uniqueStories(stories, 5).map((story) => story.title), ["Rupee falls to new low", "RBI holds rates"]);
});

test("source records say where each story was found", () => {
  const [live, saved] = toSourceRecords([{ title: "a", url: "u", foundVia: "GDELT" }, { title: "b", url: "v" }]);
  assert.equal(live.foundVia, "GDELT");
  assert.equal(saved.foundVia, "Saved news");
  assert.equal(saved.citationNumber, 2);
});
