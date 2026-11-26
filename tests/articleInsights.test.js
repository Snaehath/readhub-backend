const test = require("node:test");
const assert = require("node:assert/strict");
const { readArticleSelection, normalizeForecast } = require("../helper/articleInsights");

test("readArticleSelection accepts saved and global articles and rejects unsafe input", () => {
  assert.deepEqual(readArticleSelection({ id: "6af45f5123f83976de001540", selectedCountry: "us" }), { kind: "saved", id: "6af45f5123f83976de001540", region: "us" });
  assert.equal(readArticleSelection({ article: { title: "T", url: "https://example.com/a" } }).kind, "global");
  assert.equal(readArticleSelection({ article: { title: "T", url: "http://127.0.0.1/admin" } }), null);
  assert.equal(readArticleSelection({ article: { title: "", url: "https://example.com" } }), null);
  assert.equal(readArticleSelection({ id: "not-an-id", selectedCountry: "us" }), null);
  assert.equal(readArticleSelection("just a string"), null);
});

test("normalizeForecast cleans model output into the UI shape", () => {
  const forecast = normalizeForecast({
    outlook: " Now. ",
    timeline: [{ horizon: "Next 6 months", development: "A" }, { horizon: "", development: "dropped" }],
    scenarios: [{ name: "Most likely", likelihood: "HIGH", summary: "S", drivers: ["d1", 5, ""] }, { name: "Odd", likelihood: "certain", summary: "S2" }],
    signals: ["x", "y"],
  });
  assert.equal(forecast.outlook, "Now.");
  assert.equal(forecast.timeline.length, 1);
  assert.equal(forecast.scenarios[0].likelihood, "high");
  assert.deepEqual(forecast.scenarios[0].drivers, ["d1"]);
  assert.equal(forecast.scenarios[1].likelihood, "medium");
  assert.deepEqual(forecast.assumptions, []);
  assert.throws(() => normalizeForecast({ outlook: "", scenarios: [] }));
});
