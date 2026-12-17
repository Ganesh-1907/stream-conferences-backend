import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { connectDB } from './db.js';
import apiRouter from './routes/index.js';
import webhookRouter from './routes/webhookRoutes.js';
import { initSocket } from './services/chatSocket.js';
import { buildContentDisposition } from './services/downloadName.js';
import { safeServeHeaders } from './services/fileTypes.js';
import { attachAuth, extractToken } from './middleware/auth.js';
import { verifyToken } from './services/authTokens.js';
import { securityHeaders, stripMongoOperators, corsOptions, parseTrustProxy } from './middleware/security.js';
import { mockPaymentsAllowed, razorpayEnabled } from './services/razorpay.js';
import { stripeEnabled } from './services/stripe.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
const PORT = process.env.PORT || 7867;

app.disable('x-powered-by');
// Behind nginx on the same machine the real client IP arrives in X-Forwarded-For. Without this every
// visitor would share nginx's address and the rate limits below would lock everyone out together.
app.set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY));

// Middleware
app.use(securityHeaders);
app.use(cors(corsOptions));

// Payment gateway webhooks. They need the RAW request body (the signature covers the exact bytes),
// so they are mounted BEFORE express.json() and never go through the JSON parser.
app.use('/api/webhooks', express.raw({ type: '*/*', limit: '1mb' }), webhookRouter);

// Signed-in team members may send large JSON (e.g. embedded images); anonymous visitors only need
// small form payloads, so they get a much smaller limit.
const anonymousJson = express.json({ limit: '1mb' });
const teamJson = express.json({ limit: '25mb' });
app.use((req, res, next) => {
  const parser = verifyToken(extractToken(req)) ? teamJson : anonymousJson;
  parser(req, res, next);
});
app.use(express.urlencoded({ limit: '1mb', extended: true }));
app.use(stripMongoOperators);

// Serve uploaded files (brochure / banner / logo). An optional ?name= query
// makes the browser save the file under a readable name (see downloadName.js).
// Content-Type comes from an allow-list by extension, and anything outside it downloads instead of rendering.
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), {
  setHeaders: (res, filePath) => {
    const { headers, forceDownload } = safeServeHeaders(filePath);
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
    if (!forceDownload) {
      const disposition = buildContentDisposition(res.req?.query?.name, path.basename(filePath));
      if (disposition) res.setHeader('Content-Disposition', disposition);
    }
  }
}));

// Request logging middleware
app.use((req, res, next) => {
  console.log(`[HTTP] ${req.method} ${req.path}`);
  next();
});

// API responses are live data (and some differ per logged-in role), so they must never be
// served from a browser, proxy or CDN cache. Uploaded files set their own long-lived header
// in routes/fileRoutes.js, which overrides this default.
app.use('/api', (req, res, next) => {
  if (!req.path.startsWith('/files/')) res.setHeader('Cache-Control', 'no-store');
  next();
});

// Identify the caller from their signed token (public routes stay public).
app.use('/api', attachAuth);

// API Routes
app.use('/api', apiRouter);

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date() });
});

// 404 handler for unknown API routes
app.use('/api', (req, res) => {
  res.status(404).json({ error: `Route not found: ${req.method} ${req.originalUrl}` });
});

// Global Error Handler
app.use((err, req, res, next) => {
  // Malformed JSON / oversized body are the client's mistake, not a server fault.
  if (err && err.status >= 400 && err.status < 500) {
    return res.status(err.status).json({ error: err.status === 413 ? 'Request body too large' : 'Invalid request' });
  }
  console.error('[Error] Unhandled exception:', err);
  res.status(500).json({ error: 'Internal server error' });
});

function logPaymentConfig() {
  if (mockPaymentsAllowed) {
    console.warn('[Payments] ENABLE_MOCK_PAYMENTS=true: test payments approve themselves. Never use this in production.');
  }
  if (stripeEnabled && !process.env.STRIPE_WEBHOOK_SECRET) {
    console.warn('[Payments] STRIPE_WEBHOOK_SECRET is not set: Stripe webhooks are disabled (orders settle only when the customer\'s browser confirms).');
  }
  if (razorpayEnabled && !process.env.RAZORPAY_WEBHOOK_SECRET) {
    console.warn('[Payments] RAZORPAY_WEBHOOK_SECRET is not set: Razorpay webhooks are disabled (orders settle only when the customer\'s browser confirms).');
  }
}

// Connect database and listen
async function startServer() {
  await connectDB();
  logPaymentConfig();
  const httpServer = http.createServer(app);
  initSocket(httpServer);
  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`[Server] Express API server running on http://localhost:${PORT}`);
  });
}

startServer();
