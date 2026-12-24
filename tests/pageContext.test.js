const test = require("node:test");
const assert = require("node:assert/strict");
const { readPage, loadPage, addEvidence, citedEvidence } = require("../helper/pageContext");
const { buildPagePrompt } = require("../helper/aiPrompts");

test("readPage accepts reports and lists, and drops anything unusable", () => {
  assert.equal(readPage(undefined), null);
  assert.equal(readPage({ type: "report", id: "nope" }), null);
  assert.equal(readPage({ type: "report", id: { $ne: null } }), null);
  assert.equal(readPage({ type: "list", items: [{ title: 5 }, null] }), null);
  assert.deepEqual(readPage({ type: "report", id: "a".repeat(24), extra: 1 }), { type: "report", id: "a".repeat(24) });

  const page = readPage({ type: "list", label: "News", items: [{ title: " A  story ", url: "javascript:alert(1)", summary: "x".repeat(900) }, ...Array(40).fill({ title: "B" })] });
  assert.equal(page.items.length, 24);
  assert.equal(page.items[0].title, "A story");
  assert.equal(page.items[0].url, "");
  assert.equal(page.items[0].summary.length, 240);
});

test("list items keep their position as their citation number", async () => {
  const page = await loadPage(readPage({ type: "list", label: "Mixed", items: [{ title: "Book", by: "Author" }, { title: "Story", url: "https://example.com/a" }] }));
  assert.deepEqual(page.about.items.map((item) => item.position), [1]);
  assert.deepEqual(page.evidence.map((item) => item.citationNumber), [2]);
  assert.match(buildPagePrompt({ userQuestion: "What is this?", page: page.about, evidence: page.evidence }), /"question":"What is this\?"/);
});

test("addEvidence upgrades known stories and never reuses a number", () => {
  const evidence = [{ citationNumber: 1, onPage: true, url: "https://a.com", text: "short" }, { citationNumber: 4, onPage: true, url: "https://b.com", text: "" }];
  addEvidence(evidence, [{ url: "https://a.com", text: "the full article" }, { url: "https://c.com", text: "new" }]);
  assert.equal(evidence[0].text, "the full article");
  assert.equal(evidence.length, 3);
  assert.equal(evidence[2].citationNumber, 5);
});

test("citedEvidence hides page stories the answer did not use", () => {
  const evidence = [1, 2, 3].map((n) => ({ citationNumber: n, onPage: true, url: `https://x.com/${n}` }));
  evidence.push({ citationNumber: 4, url: "https://x.com/4" }, { citationNumber: 5, url: "" });
  assert.deepEqual(citedEvidence(evidence, "One [1] and two [2, 3].").map((item) => item.citationNumber), [1, 2, 3, 4]);
  assert.deepEqual(citedEvidence(evidence, "Nothing cited.").map((item) => item.citationNumber), [4]);
});
