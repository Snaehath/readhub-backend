const test = require("node:test");
const assert = require("node:assert/strict");
const { createRequestOptions, isPublicAddress } = require("../helper/scraperAgent");

test("recognizes loopback and private addresses as non-public", () => {
  for (const address of ["127.0.0.1", "10.0.0.8", "192.168.1.2", "::1", "169.254.1.1"]) {
    assert.equal(isPublicAddress(address), false, `${address} must not be public`);
  }
  assert.equal(isPublicAddress("not-an-ip"), false);
});

test("rejects non-HTTP(S) and credential-bearing scrape URLs", async () => {
  await assert.rejects(createRequestOptions("file:///etc/passwd"), /HTTP\(S\)/);
  await assert.rejects(createRequestOptions("https://user:secret@example.com/"), /credential-free/);
});

test("rejects local addresses and non-standard ports", async () => {
  await assert.rejects(createRequestOptions("http://127.0.0.1/"), /Non-public/);
  await assert.rejects(createRequestOptions("https://example.com:8443/"), /Non-standard ports/);
});

test("extractDescription prefers og:description, decodes entities, and skips stubs", () => {
  const { extractDescription } = require("../helper/scraperAgent");
  const html = `<head>
    <meta name="description" content="Plain description that is long enough to be used here.">
    <meta property="og:description" content="Leaders met on Tuesday to discuss the climate &amp; energy package.">
  </head>`;
  assert.equal(extractDescription(html), "Leaders met on Tuesday to discuss the climate & energy package.");
  assert.equal(extractDescription('<head><meta name="description" content="Too short"></head>'), "");
  assert.equal(extractDescription("<head></head>"), "");
  const long = extractDescription(`<head><meta name="description" content="${"word ".repeat(100)}"></head>`);
  assert.ok(long.length <= 300 && long.endsWith("…"));
});

test("inferCategory tags clear headlines and leaves vague ones untagged", () => {
  const { inferCategory } = require("../helper/newsCategory");
  assert.equal(inferCategory("India beat Australia as cricket World Cup final nears", ""), "sports");
  assert.equal(inferCategory("Central bank holds interest rates as inflation cools", ""), "business");
  assert.equal(inferCategory("Parliament passes election reform after opposition walkout", ""), "politics");
  assert.equal(inferCategory("NASA rocket launch delayed", ""), "science");
  assert.equal(inferCategory("Hospital reports dengue outbreak", ""), "health");
  assert.equal(inferCategory("He said it was a quiet day", ""), null, "'said' must not match 'ai'");
  assert.equal(inferCategory("Local fair draws crowds", ""), null);
});
