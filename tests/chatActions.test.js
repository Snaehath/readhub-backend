const test = require("node:test");
const assert = require("node:assert/strict");
const { ACTION_DEFINITIONS, isAction, runAction, nextPreferences, describePreferences } = require("../helper/chatActions");
const { geminiTools } = require("../helper/aiTools");

const reader = (regions = ["in", "us"]) => ({ userId: "u", preferences: { language: "en", regions } });

test("show_news validates filters and keeps the ones not mentioned", async () => {
  const result = await runAction("show_news", { category: "Business", region: "IN", period: "24h" }, reader());
  assert.equal(result.ok, true);
  assert.equal(result.message, "News: Business · India · past 24 hours");
  assert.deepEqual(result.action, { type: "news", filters: { category: "business", region: "in", period: "24h", sort: undefined }, reset: false });

  assert.equal((await runAction("show_news", { search: "" }, reader())).action.filters.search, "");
  assert.equal((await runAction("show_news", { category: "gossip" }, reader())).ok, false);
  assert.equal((await runAction("show_news", { region: "atlantis" }, reader())).ok, false);
  assert.equal((await runAction("show_news", { region: "mine" }, reader(["world", "in"]))).ok, false);
  assert.equal((await runAction("show_news", { region: "mine" }, reader())).ok, true);
});

test("nextPreferences adds, removes and replaces regions within the limits", () => {
  const current = { language: "en", regions: ["us", "in"] };
  assert.deepEqual(nextPreferences(current, { add_regions: ["GB", "us"] }), { language: "en", regions: ["us", "in", "gb"] });
  assert.deepEqual(nextPreferences(current, { remove_regions: ["us"], language: "hi" }), { language: "hi", regions: ["in"] });
  assert.deepEqual(nextPreferences(current, { only_regions: ["fr"] }), { language: "en", regions: ["fr"] });
  assert.deepEqual(current.regions, ["us", "in"]);
  assert.throws(() => nextPreferences(current, { remove_regions: ["us", "in"] }), /At least one/);
  assert.throws(() => nextPreferences(current, { language: "klingon" }), /not an available/);
  assert.throws(() => nextPreferences(current, { add_regions: ["gb", "ca", "au", "fr", "de", "es", "it", "br", "mx"] }), /Only 10/);
});

test("unusable actions fail with a reason instead of throwing", async () => {
  assert.equal((await runAction("change_theme", {}, reader())).ok, false);
  assert.match((await runAction("open_page", { page: "admin" }, reader())).message, /not an available page/);
  const unchanged = await runAction("update_news_preferences", { add_regions: ["in"] }, reader());
  assert.equal(unchanged.ok, true);
  assert.equal(unchanged.action, undefined);
});

test("actions are offered to the model and named for readers", () => {
  assert.equal(isAction("show_news"), true);
  assert.equal(isAction("constructor"), false);
  assert.equal(describePreferences({ language: "en", regions: ["world", "kr"] }), "English; regions: Global and South Korea");
  const names = geminiTools.functionDeclarations.map((tool) => tool.name);
  for (const { name } of ACTION_DEFINITIONS) assert.ok(names.includes(name));
  const news = geminiTools.functionDeclarations.find((tool) => tool.name === "show_news").parameters.properties;
  assert.ok(news.category.enum.includes("sports"));
});
