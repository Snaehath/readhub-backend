require("dotenv").config();

const dns = require("node:dns");
const mongoDnsServers = (process.env.MONGODB_DNS_SERVERS || "")
  .split(",")
  .map((server) => server.trim())
  .filter(Boolean);
if (mongoDnsServers.length > 0) {
  dns.setServers(mongoDnsServers);
}

const requiredEnv = ["MONGO_URI", "JWT_SECRET"];
const missingEnv = requiredEnv.filter((name) => !process.env[name]?.trim());
if (missingEnv.length > 0) {
  throw new Error(`Missing required environment variables: ${missingEnv.join(", ")}`);
}
if (Buffer.byteLength(process.env.JWT_SECRET, "utf8") < 32) {
  throw new Error("JWT_SECRET must be at least 32 bytes long.");
}
if (process.env.NEWS_INGESTION_CRON_SECRET && Buffer.byteLength(process.env.NEWS_INGESTION_CRON_SECRET, "utf8") < 32) {
  throw new Error("NEWS_INGESTION_CRON_SECRET must be at least 32 bytes long when configured.");
}
const hasAiProvider = Boolean(
  process.env.GEMINI_API_KEY?.trim()
  || process.env.OPENROUTER_API_KEY?.trim()
  || (process.env.NVIDIA_API_KEY?.trim() && process.env.NVIDIA_CHAT_MODEL?.trim()),
);
if (!hasAiProvider) {
  throw new Error("Configure an AI provider: GEMINI_API_KEY, OPENROUTER_API_KEY, or NVIDIA_API_KEY with NVIDIA_CHAT_MODEL.");
}

const port = Number(process.env.PORT || 5000);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer between 1 and 65535.");
}

const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const helmet = require("helmet");
const { apiLimiter } = require("./helper/rateLimit");
const { AUTH_COOKIE } = require("./helper/authMiddleware");
const logger = require("./helper/logger");

const newsRoutes = require("./routes/news");
const booksRoutes = require("./routes/books");
const chatBotRoute = require("./routes/chatbot");
const userRoutes = require("./routes/user");
const aiReporterRoutes = require("./routes/aiReporter");

const app = express();
app.disable("x-powered-by");
// Render's public web service sits behind one trusted load-balancer hop.
// This lets express-rate-limit use the forwarded client IP without trusting
// arbitrary proxy chains supplied by the caller.
app.set("trust proxy", 1);
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
const configuredOrigins = (process.env.FRONTEND_ORIGINS || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
const allowedOrigins = new Set([
  "https://readhub-frontend.vercel.app",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  ...configuredOrigins,
]);

app.use(
  cors({
    origin(origin, callback) {
      callback(null, !origin || allowedOrigins.has(origin));
    },
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: true,
  }),
);
app.use(express.json({ limit: "1mb" }));
app.use((req, _res, next) => {
  req.cookies = {};
  for (const part of (req.headers.cookie || "").split(";")) {
    const separator = part.indexOf("=");
    if (separator < 1) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    try {
      req.cookies[name] = decodeURIComponent(value);
    } catch (_error) {
      // Ignore malformed cookie values; auth will fail closed.
    }
  }
  next();
});
const isDevelopment = process.env.NODE_ENV !== "production";
const isLocalOrigin = (origin) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin);

// A request proxied by the ReadHub frontend (Next.js rewrite) carries the page's
// Origin plus X-Forwarded-Host for the host the browser actually used. When they
// match, the request came from our own site on whatever domain or port it runs
// (preview deploys, LAN IPs, a different dev port). A malicious site cannot
// forge this: its Origin differs, and a browser cannot add X-Forwarded-Host
// without a CORS preflight, which is rejected for unknown origins.
function isSameSiteProxied(req, origin) {
  const forwardedHost = req.get("x-forwarded-host")?.split(",")[0].trim().toLowerCase();
  if (!forwardedHost) return false;
  try {
    return new URL(origin).host.toLowerCase() === forwardedHost;
  } catch {
    return false;
  }
}

const isTrustedOrigin = (req, origin) =>
  allowedOrigins.has(origin) || isSameSiteProxied(req, origin) || (isDevelopment && isLocalOrigin(origin));

// CSRF defence for cookie auth: mutations must come from a trusted origin.
app.use("/api", (req, res, next) => {
  const isMutation = !["GET", "HEAD", "OPTIONS"].includes(req.method);
  if (!isMutation) return next();
  const origin = req.get("origin");
  if ((origin && !isTrustedOrigin(req, origin)) || (!origin && req.cookies?.[AUTH_COOKIE])) {
    logger.warn("request_origin_rejected", { origin: origin || null, forwardedHost: req.get("x-forwarded-host") || null, path: req.path });
    return res.status(403).json({ error: "This site isn't allowed to make that request. If you run ReadHub on a custom domain, add it to FRONTEND_ORIGINS on the backend." });
  }
  return next();
});
app.get("/health/live", (_req, res) => {
  res.status(200).json({ status: "ok" });
});

app.get("/health/ready", (_req, res) => {
  const isReady = mongoose.connection.readyState === 1;
  res.status(isReady ? 200 : 503).json({ status: isReady ? "ready" : "not_ready" });
});

app.use("/api", apiLimiter);

app.use("/api/news", newsRoutes);
app.use("/api/books", booksRoutes);
app.use("/api/user", userRoutes);
app.use("/api/ai", chatBotRoute);
app.use("/api/ai-hub/news", aiReporterRoutes);

app.use((_req, res) => {
  res.status(404).json({ error: "Not found" });
});

app.use((err, _req, res, _next) => {
  if (err.type === "entity.too.large") {
    return res.status(413).json({ error: "Request body is too large." });
  }
  if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
    return res.status(400).json({ error: "Request body must contain valid JSON." });
  }
  logger.error("unhandled_request_error", { errorType: err.name || "Error", code: err.code || null });
  if (res.headersSent) return res.end();
  return res.status(500).json({ error: "Internal server error." });
});

async function startServer() {
  await mongoose.connect(process.env.MONGO_URI);
  logger.info("mongodb_connected");

  const server = app.listen(port, () => {
    logger.info("server_listening", { port });
  });

  let isShuttingDown = false;
  const shutdown = (signal) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    logger.info("server_shutdown", { signal });
    server.close(async (error) => {
      if (error) process.exitCode = 1;
      try {
        await mongoose.disconnect();
      } catch (_disconnectError) {
        process.exitCode = 1;
      }
    });
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

startServer().catch((err) => {
  const message = String(err.message || "Unknown startup error")
    .replace(/mongodb(?:\+srv)?:\/\/[^@\s]+@/gi, "mongodb+srv://[redacted]@");
  logger.error("backend_startup_failed", { code: err.code || null, message });
  process.exitCode = 1;
});
