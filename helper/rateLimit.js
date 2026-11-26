const { rateLimit, ipKeyGenerator } = require("express-rate-limit");

const WINDOW_MS = 15 * 60 * 1000;

const createLimiter = (limit, message, options = {}) => rateLimit({
  windowMs: WINDOW_MS,
  limit,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: message },
  ...options,
});

// Authenticated AI routes are limited per account (mount after requireAuth), so
// users behind a shared IP do not exhaust each other's quota.
const perUserKey = (req) => (req.authUser?.userId ? `user:${req.authUser.userId}` : ipKeyGenerator(req.ip));

const apiLimiter = createLimiter(300, "Too many requests. Please try again later.");
const authLimiter = createLimiter(10, "Too many authentication attempts. Please try again later.", { skipSuccessfulRequests: true });
const chatLimiter = createLimiter(30, "You've reached the assistant limit. Please try again in a few minutes.", { keyGenerator: perUserKey });
const aiLimiter = createLimiter(15, "AI analysis limit reached. Please try again in a few minutes.", { keyGenerator: perUserKey });
const adminJobLimiter = createLimiter(10, "Too many admin jobs. Please try again later.", { keyGenerator: perUserKey });

module.exports = { apiLimiter, authLimiter, chatLimiter, aiLimiter, adminJobLimiter };
