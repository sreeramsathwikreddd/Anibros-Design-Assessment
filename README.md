# Anibros Market — Web Developer Intern Assessment

Marketplace application for **Anibros Design Private Limited**. The root URL opens a live product catalogue (not a company landing page). Shoppers, sellers, and administrators use separate journeys. Analytics and AI usage numbers come from MongoDB records, not hardcoded dashboards.

## Stack

- Frontend: `AD_frontend.html` + `AD_main.js` (HTML, CSS, vanilla JavaScript)
- Backend: `AD_backend.js` (Node.js, Express, Mongoose)
- Database: MongoDB

## Environment variables

Copy `.env.example` to `.env` and fill in local values. **Do not commit `.env` or real keys.**

| Name | Purpose |
| --- | --- |
| `PORT` | HTTP port (default `3000`) |
| `MONGODB_URI` | MongoDB connection string |
| `JWT_SECRET` | Signing secret for session tokens |
| `JWT_EXPIRES_IN` | Token lifetime (default `7d`) |
| `GEMINI_API_KEY` | Server-only Google Gemini key |
| `GEMINI_MODEL` | Optional, default `gemini-2.5-flash` |
| `GROQ_API_KEY` | Server-only Groq key |
| `GROQ_MODEL` | Optional, default `llama-3.3-70b-versatile` |
| `SEED_ON_START` | `true` (default) runs the idempotent seed on boot |

`GEMINI_API_KEY`, `GROQ_API_KEY`, `JWT_SECRET`, and `MONGODB_URI` stay on the server. They are never sent to the browser.

## Database setup

1. Install [MongoDB Community Server](https://www.mongodb.com/try/download/community) or use MongoDB Atlas.
2. Create a database (the URI in `.env.example` uses `ad_marketplace`).
3. Confirm the process accepts connections at the URI you set.

## Local setup and startup

```bash
cd "<project folder>"
copy .env.example .env
npm install
npm start
```

Development (Node 18+ file watch):

```bash
npm run dev
```

Open [http://localhost:3000/](http://localhost:3000/). The catalogue is the home view.

## Seed

The seed is **idempotent** (upserts demo users, stores, products, sample orders, analytics events, and AI telemetry).

- Automatic: `SEED_ON_START=true` (default) while running `npm start`
- Manual: `npm run seed` (connects, seeds, then exits)

Re-running seed does not duplicate demo emails or SKUs.

## Demo accounts

Use these **working demo credentials** (local assessment data only):

| Role | Email | Password | Notes |
| --- | --- | --- | --- |
| Customer | `customer@anibros.demo` | `Customer#Demo1` | Orders, wishlist, profile |
| Seller (Growth) | `seller@anibros.demo` | `Seller#Demo1` | Northline Goods store |
| Seller (Free) | `seller-free@anibros.demo` | `Seller#Demo1` | Plan-limit demo |
| Admin | `admin@anibros.demo` | `Admin#Demo1` | Holds, marketplace, AI usage |

A fifth account, `seller-held@anibros.demo` / `Seller#Demo1`, is pre-held so the storefront can demonstrate seller-hold hiding. Sign-in works; catalogue listings for that seller stay hidden until an admin restores the account.

## Gemini and Groq

Product assistant calls run only on the backend:

- `POST /api/ai/assistant` with `{ message, history, provider: "gemini" | "groq" }`
- Catalogue context is built from **non-held** live MongoDB products (held sellers/products are excluded)
- The selected provider is tried first; if it fails (missing key, provider error, or rate limit), the other configured provider is attempted as a fallback
- Every provider attempt is stored in MongoDB (`AiLog`) for the admin AI usage view (provider, model, tokens, success/failure, latency, timestamp)

If both providers are unavailable/misconfigured, the API returns a clear `503`/`502` error. Provider rate limits return `429`. API keys are read only from server environment variables and are never exposed to the browser.

## Test commands

```bash
npm test
curl http://localhost:3000/api/health
curl http://localhost:3000/api/products
```

`npm test` runs the Node test runner (`node --test`) against `AD_backend.test.js`. The included tests cover pure business rules (plan limits, date-range clamping, hold visibility, order status/progress, public user shaping, email validation, and day-series bucketing) without requiring a running MongoDB instance.

Manual checks:

1. Root `/` shows filterable catalogue immediately.
2. Customer: product detail → cart → checkout → order progress → profile.
3. Seller: store, products/variants/inventory, plan switch Free ↔ Growth, fulfilment, analytics date range.
4. Admin: hold/restore a seller and a product; confirm they disappear from `/` and `/api/products`.
5. Assistant: ask a spec question, a follow-up, and a comparison; confirm admin AI usage rows increase after real calls.

## Project files

- `AD_backend.js` — API, schemas, seed, auth, checkout, analytics, Gemini + Groq
- `AD_frontend.html` — markup and commerce CSS
- `AD_main.js` — client application
- `AD_backend.test.js` — Node test-runner checks for core business rules
- `package.json`, `.env.example`, `.gitignore`, `README.md`, `TECHNICAL_OVERVIEW.md`
