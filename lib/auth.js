const crypto = require("crypto");
const db = require("./db");

const SCRYPT_KEYLEN = 64;
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days, matches the old cookie Max-Age

function hashPassword(plain) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(plain, salt, SCRYPT_KEYLEN);
  return `scrypt:${salt.toString("hex")}:${hash.toString("hex")}`;
}

function verifyPassword(plain, stored) {
  if (!stored) return false;
  const parts = stored.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const salt = Buffer.from(parts[1], "hex");
  const expected = Buffer.from(parts[2], "hex");
  const actual = crypto.scryptSync(plain, salt, expected.length);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// Returns a fresh token on success, or null on bad username/password.
function login(username, plainPassword) {
  const user = db.getUser(username);
  if (!user || !verifyPassword(plainPassword, user.password_hash)) return null;
  const token = crypto.randomBytes(24).toString("hex");
  db.createAuthToken(token, username, TOKEN_TTL_MS);
  return token;
}

// Returns the owning username, or null if the token is missing/invalid/expired.
function isAuthed(token) {
  if (!token) return null;
  return db.getTokenUsername(token);
}

module.exports = { hashPassword, verifyPassword, login, isAuthed, TOKEN_TTL_MS };
