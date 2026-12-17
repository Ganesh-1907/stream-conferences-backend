# stream-conferences-backend

---

## Security, payments and testing (read before deploying)

**Deploy the backend and the admin hub together.** The API now identifies people by a signed login token
instead of the old `x-user-role` / `x-user-name` headers (which are ignored). The hub sends the token
automatically; an old hub build would show "session expired". Everyone signs in once more after the deploy.

**Required / recommended environment variables** (full list with comments in `.env.example`):

| Variable | Purpose |
|---|---|
| `JWT_SECRET` | Signs login tokens (>= 32 chars, `openssl rand -hex 48`). Same value on every instance. If missing the API still starts but uses a temporary secret and logs a warning. |
| `STRIPE_WEBHOOK_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | Signing secrets for the payment webhooks (below). Without them the matching webhook answers 503. |
| `CORS_ORIGINS` | Optional allow-list of browser origins (supports `*` wildcards). Empty = every origin, as before. |
| `ADMIN_INITIAL_PASSWORD` | Only for the very first admin on an empty database. |
| `ENABLE_MOCK_PAYMENTS` | **Development only.** Never set in production: payments then approve themselves. |

**Payment webhooks.** Register these URLs in the gateway dashboards, then put each signing secret in `.env`:

* Stripe → `https://<api-host>/api/webhooks/stripe` — events `payment_intent.succeeded`, `payment_intent.payment_failed`
* Razorpay → `https://<api-host>/api/webhooks/razorpay` — events `payment.captured`, `order.paid`, `payment.failed`

The webhook and the browser's confirmation call both settle an order through one atomic step, so a payment is
recorded and the receipt e-mailed exactly once even if both arrive. Prices are computed on the server from the
event's fee table; the amount sent by the browser is only checked against it.

**Behind nginx:** the API trusts `X-Forwarded-For` from the same machine (`TRUST_PROXY=loopback`) so rate limits see
each visitor's real IP. Make sure nginx sets `X-Forwarded-For` and `X-Forwarded-Proto`.

**Tests.** `npm run test:mongo` starts a throw-away MongoDB on port 27555, then `npm test` runs the integration
suite (it starts the real server against a uniquely named temporary database; your `.env` and real credentials are
never loaded).

**Runtime requirements (Mongoose 9).** The app runs on Mongoose 9 / MongoDB driver 7 (`mongoose` 9.13.4, `mongodb`
7.9.1), which closed the last `npm audit --omit=dev` advisories. It needs **Node.js 20.19.0 or newer** and a
**MongoDB server 4.4 or newer**: the driver refuses to connect to anything older (it fails with "this version of the
Node.js Driver requires at least 9 (MongoDB 4.4)") and Mongoose's own compatibility table lists Mongoose 9 for MongoDB 6.x, 7.x and 8.x. Check
`node --version` and `mongod --version` on the production host before deploying this upgrade.
