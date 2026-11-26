const jwt = require("jsonwebtoken");
const User = require("../models/user");

const JWT_SECRET = process.env.JWT_SECRET;
const AUTH_COOKIE = "readhub_token";
const TOKEN_TTL_SECONDS = 24 * 60 * 60;

const cookieOptions = () => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "lax",
  path: "/api",
});

function signToken(user) {
  return jwt.sign({ userId: user._id, role: user.role }, JWT_SECRET, { expiresIn: TOKEN_TTL_SECONDS });
}

function verifyToken(token) {
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch (_error) {
    return null;
  }
}

function readAuthToken(req) {
  const cookieToken = req.cookies?.[AUTH_COOKIE];
  if (typeof cookieToken === "string" && cookieToken) return cookieToken;
  const [scheme, token, extra] = (req.headers.authorization || "").split(" ");
  return scheme === "Bearer" && token && !extra ? token : null;
}

function readAuthUser(req) {
  const token = readAuthToken(req);
  const user = token ? verifyToken(token) : null;
  return user?.userId ? user : null;
}

function requireAuth(req, res, next) {
  const user = readAuthUser(req);
  if (!user) return res.status(401).json({ error: "Authentication required." });
  req.authUser = user;
  return next();
}

async function requireAdmin(req, res, next) {
  const user = readAuthUser(req);
  if (!user) return res.status(401).json({ error: "Authentication required." });
  // Re-check the role in the database so a demoted admin's token stops working.
  const currentUser = await User.findById(user.userId).select("role").lean();
  if (currentUser?.role !== "admin") return res.status(403).json({ error: "Admins only." });
  req.authUser = user;
  return next();
}

function setAuthCookie(res, token) {
  res.cookie(AUTH_COOKIE, token, { ...cookieOptions(), maxAge: TOKEN_TTL_SECONDS * 1000 });
}

function clearAuthCookie(res) {
  res.clearCookie(AUTH_COOKIE, cookieOptions());
}

module.exports = { AUTH_COOKIE, signToken, readAuthUser, requireAuth, requireAdmin, setAuthCookie, clearAuthCookie };
