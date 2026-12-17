import crypto from 'crypto';
import jwt from 'jsonwebtoken';

// Signed session tokens (HS256 JWT). The server trusts ONLY a token it signed itself —
// never a client-supplied role/username header or query string.

const ISSUER = 'stream-conferences';
export const TOKEN_TTL_SECONDS = 8 * 60 * 60; // 8 hours; renewed automatically while the user is active
const MIN_SECRET_LENGTH = 32;

let secret = process.env.JWT_SECRET;
if (!secret || secret.length < MIN_SECRET_LENGTH) {
  // Fail safe, not fail closed: a missing secret must not take the API down, but it must never
  // fall back to a guessable value. A random per-process secret keeps tokens unforgeable;
  // the only cost is that everyone has to sign in again after each restart.
  secret = crypto.randomBytes(48).toString('hex');
  console.warn(
    '[Auth] JWT_SECRET is missing or shorter than 32 characters. Using a temporary random secret: ' +
    'all sessions will be reset on every restart. Set JWT_SECRET in the environment (e.g. `openssl rand -hex 48`).'
  );
}

export function signToken(user) {
  return jwt.sign(
    { username: user.username, role: user.role },
    secret,
    { algorithm: 'HS256', expiresIn: TOKEN_TTL_SECONDS, issuer: ISSUER, subject: String(user._id) }
  );
}

/** Returns the decoded payload, or null for anything that is not a valid, unexpired token we signed. */
export function verifyToken(token) {
  if (typeof token !== 'string' || !token) return null;
  try {
    return jwt.verify(token, secret, { algorithms: ['HS256'], issuer: ISSUER });
  } catch {
    return null;
  }
}

/** True when less than half of the token's lifetime is left, so an active user gets a fresh one. */
export function shouldRefresh(payload) {
  if (!payload?.exp) return false;
  const remaining = payload.exp - Math.floor(Date.now() / 1000);
  return remaining < TOKEN_TTL_SECONDS / 2;
}

export function tokenExpiresAt(token) {
  const decoded = jwt.decode(token);
  return decoded?.exp ? decoded.exp * 1000 : null;
}
