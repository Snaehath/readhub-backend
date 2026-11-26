const httpClient = require("./httpClient");
const cheerio = require("cheerio");
const dns = require("dns").promises;
const http = require("http");
const https = require("https");
const ipaddr = require("ipaddr.js");
const logger = require("./logger");

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const MAX_TEXT_CHARS = 15000;

function isPublicAddress(address) {
  try {
    let parsed = ipaddr.parse(address);
    if (parsed.kind() === "ipv6" && parsed.isIPv4MappedAddress()) {
      parsed = parsed.toIPv4Address();
    }
    return parsed.range() === "unicast";
  } catch (_error) {
    return false;
  }
}

async function resolvePublicAddresses(hostname) {
  const unwrappedHost = hostname.replace(/^\[|\]$/g, "");
  if (ipaddr.isValid(unwrappedHost)) {
    if (!isPublicAddress(unwrappedHost)) throw new Error("Non-public address");
    const parsed = ipaddr.parse(unwrappedHost);
    return [{ address: unwrappedHost, family: parsed.kind() === "ipv4" ? 4 : 6 }];
  }

  if (/(^|\.)(localhost|local|internal|test|invalid)$/i.test(unwrappedHost)) {
    throw new Error("Local hostnames are not allowed");
  }

  const addresses = await dns.lookup(unwrappedHost, { all: true, verbatim: true });
  if (addresses.length === 0 || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new Error("Host resolves to a non-public address");
  }
  return addresses;
}

// Pin the socket to the addresses validated above so DNS rebinding cannot swap
// in a private address between the check and the connection.
function createPinnedLookup(addresses) {
  return (_hostname, options, callback) => {
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    const candidates = options?.family
      ? addresses.filter((entry) => entry.family === options.family)
      : addresses;
    if (candidates.length === 0) return callback(new Error("No validated address for host"));
    if (options?.all) return callback(null, candidates.map((entry) => ({ ...entry })));
    return callback(null, candidates[0].address, candidates[0].family);
  };
}

async function createRequestOptions(url) {
  if (typeof url !== "string" || url.length > 2048) throw new Error("Invalid URL");
  const parsedUrl = new URL(url);
  if (!["http:", "https:"].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password) {
    throw new Error("Only credential-free HTTP(S) URLs are allowed");
  }
  const standardPort = parsedUrl.protocol === "https:" ? "443" : "80";
  if (parsedUrl.port && parsedUrl.port !== standardPort) {
    throw new Error("Non-standard ports are not allowed");
  }

  const lookup = createPinnedLookup(await resolvePublicAddresses(parsedUrl.hostname));
  return {
    url: parsedUrl,
    httpAgent: new http.Agent({ lookup }),
    httpsAgent: new https.Agent({ lookup }),
  };
}

// Prefer paragraph text inside the main article container; fall back to the
// container's full text. This drops most menus, promos, and footers.
function extractArticleText(html) {
  const $ = cheerio.load(html);
  $("script, style, noscript, svg, nav, footer, header, aside, form, iframe, figure, [role=navigation], [aria-hidden=true], .ads, .ad, .advert, .sidebar, .related, .newsletter, .share, .social").remove();

  const container = $("article, [itemprop=articleBody], .article-body, .article-content, .story-body, .post-content, #article-body, main").first();
  const scope = container.length ? container : $("body");
  const paragraphs = scope
    .find("p")
    .map((_index, element) => $(element).text().replace(/\s+/g, " ").trim())
    .get()
    .filter((text) => text.length > 40);

  const text = paragraphs.length >= 3 ? paragraphs.join("\n\n") : scope.text().replace(/\s+/g, " ").trim();
  return text.slice(0, MAX_TEXT_CHARS);
}

/**
 * Fetch a public web page and return its readable article text, or "" when the
 * page cannot be fetched or parsed. Every redirect hop is re-validated.
 */
async function scrapeUrl(url, signal) {
  let currentUrl = url;
  let hostname = "unknown";
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const request = await createRequestOptions(currentUrl);
      hostname = request.url.hostname;
      const response = await httpClient.get(request.url.href, {
        httpAgent: request.httpAgent,
        httpsAgent: request.httpsAgent,
        proxy: false,
        maxRedirects: 0,
        validateStatus: (status) => status >= 200 && status < 400,
        maxContentLength: MAX_RESPONSE_BYTES,
        maxBodyLength: MAX_RESPONSE_BYTES,
        responseType: "text",
        timeout: 10000,
        signal,
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
        },
      });

      if (response.status >= 300) {
        const location = response.headers.location;
        if (!location) return "";
        currentUrl = new URL(location, request.url).href;
        continue;
      }
      if (!/html/i.test(response.headers["content-type"] || "html")) return "";
      return extractArticleText(response.data);
    }
    return "";
  } catch (error) {
    if (!signal?.aborted) {
      logger.warn("scrape_failed", { host: hostname, code: error.response?.status || error.code || error.name || "unknown" });
    }
    return "";
  }
}

module.exports = { scrapeUrl, createRequestOptions, isPublicAddress, extractArticleText };
