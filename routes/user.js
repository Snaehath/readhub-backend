const express = require("express");
const bcrypt = require("bcrypt");
const mongoose = require("mongoose");
const User = require("../models/user");
const logger = require("../helper/logger");
const { requireAuth, requireAdmin, signToken, setAuthCookie, clearAuthCookie } = require("../helper/authMiddleware");
const { authLimiter } = require("../helper/rateLimit");
const { isValidCountry, isValidLanguage } = require("../helper/globalNews");

const router = express.Router();
const BCRYPT_ROUNDS = 10;
// Compared against when the email is unknown so response timing does not reveal accounts.
const DUMMY_PASSWORD_HASH = "$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";

const passwordBytes = (password) => Buffer.byteLength(password, "utf8");
const isValidEmail = (email) => typeof email === "string" && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
const isValidPassword = (password) => typeof password === "string" && passwordBytes(password) >= 10 && passwordBytes(password) <= 72;
const isValidUsername = (username) => typeof username === "string" && username.trim().length >= 1 && username.trim().length <= 40;
const isValidAvatar = (avatar) => {
  if (typeof avatar !== "string" || avatar.length > 2048) return false;
  if (avatar.startsWith("/") && !avatar.startsWith("//")) return true;
  try {
    return new URL(avatar).protocol === "https:";
  } catch (_error) {
    return false;
  }
};
const normalizeEmail = (email) => (typeof email === "string" ? email.trim().toLowerCase() : "");

const publicUser = (user) => ({
  id: user._id,
  email: user.email,
  username: user.username,
  avatar: user.avatar,
  role: user.role,
  createdAt: user.createdAt,
});

const logError = (event, error) => logger.error(event, { code: error.code || error.name || "unknown" });

router.post("/addUser", authLimiter, async (req, res) => {
  const { username, password, avatar } = req.body || {};
  const email = normalizeEmail(req.body?.email);
  if (!isValidEmail(email) || !isValidPassword(password)) {
    return res.status(400).json({ error: "Provide a valid email and a password between 10 and 72 characters." });
  }
  if (username !== undefined && !isValidUsername(username)) {
    return res.status(400).json({ error: "Username must be between 1 and 40 characters." });
  }
  if (avatar !== undefined && !isValidAvatar(avatar)) {
    return res.status(400).json({ error: "Avatar must be an HTTPS URL or a local path." });
  }

  try {
    const user = await User.create({
      email,
      username: username?.trim(),
      passwordhash: await bcrypt.hash(password, BCRYPT_ROUNDS),
      avatar,
    });
    return res.status(201).json({ message: "User created successfully", user: publicUser(user) });
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ error: "An account with this email already exists." });
    logError("user_create_failed", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/login", authLimiter, async (req, res) => {
  const { password } = req.body || {};
  const email = normalizeEmail(req.body?.email);
  if (!isValidEmail(email) || typeof password !== "string" || passwordBytes(password) < 1 || passwordBytes(password) > 72) {
    return res.status(400).json({ error: "Valid email and password are required." });
  }

  try {
    const user = await User.findOne({ email }).select("email username avatar role createdAt passwordhash").lean();
    const isMatch = await bcrypt.compare(password, user?.passwordhash || DUMMY_PASSWORD_HASH);
    if (!user || !isMatch) return res.status(401).json({ error: "Invalid email or password." });

    setAuthCookie(res, signToken(user));
    return res.status(200).json({ message: "Login successful", user: publicUser(user) });
  } catch (error) {
    logError("login_failed", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/logout", (_req, res) => {
  clearAuthCookie(res);
  return res.status(204).end();
});

// Current user profile. Chat sessions are served by /api/ai/history instead.
router.get("/me", requireAuth, async (req, res) => {
  try {
    const user = await User.findById(req.authUser.userId).select("-passwordhash -sessions").lean();
    if (!user) return res.status(404).json({ error: "User not found." });
    res.set("Cache-Control", "private, no-store");
    return res.status(200).json(user);
  } catch (error) {
    logError("me_failed", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.put("/update", requireAuth, async (req, res) => {
  const { username, avatar } = req.body || {};
  if (username === undefined && avatar === undefined) {
    return res.status(400).json({ error: "Provide a username or avatar to update." });
  }
  if (username !== undefined && !isValidUsername(username)) {
    return res.status(400).json({ error: "Username must be between 1 and 40 characters." });
  }
  if (avatar !== undefined && !isValidAvatar(avatar)) {
    return res.status(400).json({ error: "Avatar must be an HTTPS URL or a local path." });
  }

  try {
    const update = {
      ...(username !== undefined ? { username: username.trim() } : {}),
      ...(avatar !== undefined ? { avatar } : {}),
    };
    const user = await User.findByIdAndUpdate(req.authUser.userId, { $set: update }, { new: true })
      .select("email username avatar role createdAt")
      .lean();
    if (!user) return res.status(404).json({ error: "User not found." });
    return res.status(200).json({ message: "User updated successfully", user: publicUser(user) });
  } catch (error) {
    logError("user_update_failed", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.patch("/update-role", requireAdmin, async (req, res) => {
  const { targetUserId, newRole } = req.body || {};
  if (typeof targetUserId !== "string" || !mongoose.isValidObjectId(targetUserId)) {
    return res.status(400).json({ error: "A valid target user ID is required." });
  }
  if (!["user", "admin"].includes(newRole)) {
    return res.status(400).json({ error: "Invalid role specified." });
  }
  try {
    const user = await User.findByIdAndUpdate(targetUserId, { $set: { role: newRole } }, { new: true }).select("role").lean();
    if (!user) return res.status(404).json({ error: "Target user not found." });
    return res.status(200).json({ message: "Role updated.", userId: user._id, newRole: user.role });
  } catch (error) {
    logError("role_update_failed", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.delete("/account", requireAuth, authLimiter, async (req, res) => {
  const password = req.body?.password;
  if (typeof password !== "string" || !password || passwordBytes(password) > 72) {
    return res.status(400).json({ error: "Confirm your password to delete this account." });
  }
  try {
    const user = await User.findById(req.authUser.userId).select("passwordhash").lean();
    if (!user || !(await bcrypt.compare(password, user.passwordhash))) {
      return res.status(401).json({ error: "Password confirmation failed." });
    }
    await User.deleteOne({ _id: user._id });
    clearAuthCookie(res);
    return res.status(204).end();
  } catch (error) {
    logError("account_delete_failed", error);
    return res.status(500).json({ error: "Unable to delete the account." });
  }
});

const MAX_REGIONS = 10;

// News preferences: one language and up to MAX_REGIONS regions ("world" = Global).
router.put("/preferences", requireAuth, async (req, res) => {
  const { language, regions, onboarded } = req.body || {};
  if (typeof language !== "string" || language === "all" || !isValidLanguage(language)) {
    return res.status(400).json({ error: "Choose a supported language." });
  }
  const uniqueRegions = Array.isArray(regions) ? [...new Set(regions)] : [];
  if (uniqueRegions.length === 0 || uniqueRegions.length > MAX_REGIONS || !uniqueRegions.every((region) => typeof region === "string" && isValidCountry(region))) {
    return res.status(400).json({ error: `Choose between 1 and ${MAX_REGIONS} supported regions.` });
  }
  try {
    const user = await User.findByIdAndUpdate(
      req.authUser.userId,
      { $set: { preferences: { language, regions: uniqueRegions, onboarded: onboarded !== false } } },
      { new: true },
    ).select("preferences").lean();
    if (!user) return res.status(404).json({ error: "User not found." });
    return res.status(200).json({ preferences: user.preferences });
  } catch (error) {
    logError("preferences_update_failed", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

// Toggle a like or bookmark atomically; returns the updated list for that country.
const toggleSaved = (kind) => async (req, res) => {
  const { newsId, country } = req.body || {};
  if (typeof newsId !== "string" || !mongoose.isValidObjectId(newsId) || !["us", "in"].includes(country)) {
    return res.status(400).json({ error: "newsId and valid country (us/in) are required." });
  }
  const field = `${kind}_${country}`;
  const id = new mongoose.Types.ObjectId(newsId);
  try {
    const userId = req.authUser.userId;
    let user = await User.findOneAndUpdate({ _id: userId, [field]: id }, { $pull: { [field]: id } }, { new: true }).select(field).lean();
    const added = !user;
    if (added) {
      user = await User.findByIdAndUpdate(userId, { $addToSet: { [field]: id } }, { new: true }).select(field).lean();
      if (!user) return res.status(404).json({ error: "User not found." });
    }
    return res.status(200).json({
      message: added ? `Added to ${kind}` : `Removed from ${kind}`,
      added,
      [kind]: user[field],
    });
  } catch (error) {
    logError(`${kind}_toggle_failed`, error);
    return res.status(500).json({ error: "Internal server error" });
  }
};

router.post("/like-news", requireAuth, toggleSaved("likes"));
router.post("/bookmark-news", requireAuth, toggleSaved("bookmarks"));

module.exports = router;
