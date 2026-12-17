// Cross-cutting protections applied in server.js: security headers, Mongo-operator stripping,
// CORS origin matching and trust-proxy parsing.

/** Basic hardening headers for every response. */
export function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  // The sites on other domains load images / PDFs from this API, so allow cross-origin embedding.
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  if (req.secure) {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  }
  next();
}

function stripOperators(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 20) return;
  for (const key of Object.keys(value)) {
    if (key.startsWith('$')) {
      delete value[key];
    } else {
      stripOperators(value[key], depth + 1);
    }
  }
}

/**
 * Removes MongoDB operator keys ("$ne", "$gt", "$where", ...) from request input so a caller can
 * never turn `?eventId=x` or `{ "email": ... }` into a query operator (NoSQL injection).
 */
export function stripMongoOperators(req, res, next) {
  stripOperators(req.body);
  stripOperators(req.query);
  stripOperators(req.params);
  next();
}

// ---- CORS ---------------------------------------------------------------
// CORS_ORIGINS is a comma-separated list; entries may contain a "*" wildcard, e.g.
//   https://admin.example.com,https://*.example.com,http://localhost:5175
// When it is not set, every origin is allowed (the previous behaviour). That is safe for the
// token-based API because requests carry no ambient cookies, but production should set it.
function buildMatcher(pattern) {
  if (pattern === '*') return () => true;
  const regex = new RegExp(
    '^' + pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[a-z0-9-]+(?:\\.[a-z0-9-]+)*') + '$',
    'i'
  );
  return (origin) => regex.test(origin);
}

const configuredOrigins = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean)
  .map(buildMatcher);

export function corsOrigin(origin, callback) {
  if (!origin || configuredOrigins.length === 0) return callback(null, true);
  callback(null, configuredOrigins.some((match) => match(origin)));
}

export const corsOptions = {
  origin: corsOrigin,
  exposedHeaders: ['X-Refreshed-Token', 'Content-Disposition']
};

/** Value for app.set('trust proxy', ...). Default "loopback": trust nginx running on the same host. */
export function parseTrustProxy(value) {
  if (value === undefined || value === '') return 'loopback';
  if (/^\d+$/.test(value)) return Number(value);
  if (value === 'true') return true;
  if (value === 'false') return false;
  return value;
}
