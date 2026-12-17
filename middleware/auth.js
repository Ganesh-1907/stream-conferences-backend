import { User } from '../models/User.js';
import { verifyToken, signToken, shouldRefresh } from '../services/authTokens.js';

// ---------------------------------------------------------------------------
// Authentication = a signed bearer token issued by POST /api/auth/login.
// The role and username are read ONLY from that verified token (and the live user
// record). The old `x-user-role` / `x-user-name` headers and `?role=` query string are
// ignored: they were client-controlled, so anyone could claim to be an admin.
// ---------------------------------------------------------------------------

export function extractToken(req) {
  const header = req.headers?.authorization;
  if (typeof header === 'string' && /^Bearer\s+/i.test(header)) {
    return header.replace(/^Bearer\s+/i, '').trim();
  }
  return null;
}

// Short-lived cache so we re-check "is this account still active / what is its role"
// at most once every 30s per user instead of on every request.
const USER_CACHE_TTL_MS = 30 * 1000;
const userCache = new Map();

export function invalidateAuthCache(username) {
  if (username) userCache.delete(username);
  else userCache.clear();
}

async function loadAccount(username) {
  const hit = userCache.get(username);
  if (hit && Date.now() - hit.at < USER_CACHE_TTL_MS) return hit.user;
  const user = await User.findOne({ username }).select('_id username role isActive').lean();
  userCache.set(username, { user, at: Date.now() });
  if (userCache.size > 500) userCache.clear();
  return user;
}

/** Resolves a token string to { id, username, role } or null (shared by HTTP and socket.io). */
export async function resolveAccount(token) {
  const payload = verifyToken(token);
  if (!payload?.username) return null;
  const user = await loadAccount(payload.username);
  if (!user || user.isActive === false) return null;
  return { id: String(user._id), username: user.username, role: user.role, payload, user };
}

/**
 * Global middleware: attaches req.auth when a valid token is presented. It never rejects by
 * itself (public endpoints stay public); protected routes use requireUser / requireAdmin.
 */
export async function attachAuth(req, res, next) {
  const token = extractToken(req);
  if (!token) return next();
  try {
    const account = await resolveAccount(token);
    if (account) {
      req.auth = { id: account.id, username: account.username, role: account.role };
      if (shouldRefresh(account.payload)) {
        res.setHeader('X-Refreshed-Token', signToken(account.user));
      }
    }
  } catch (err) {
    console.error('[Auth] token check failed:', err.message);
  }
  next();
}

export function getUserContext(req) {
  return { role: req.auth?.role, username: req.auth?.username };
}

export function requireUser(req, res, next) {
  if (!req.auth?.username) {
    return res.status(401).json({ error: 'Unauthorized: please sign in' });
  }
  next();
}

export function requireAdmin(req, res, next) {
  if (!req.auth?.username) {
    return res.status(401).json({ error: 'Unauthorized: please sign in' });
  }
  if (req.auth.role !== 'admin') {
    return res.status(403).json({ error: 'Forbidden: Only administrators can perform this action' });
  }
  next();
}
