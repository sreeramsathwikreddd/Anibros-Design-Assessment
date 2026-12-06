# Technical overview

Anibros Market is a single-process Express application with a static vanilla frontend. MongoDB holds users, stores, products (with variants), orders, analytics events, and AI telemetry. There are no hardcoded dashboard metrics: every KPI is aggregated from collections with a selectable date range.

## Architecture

```mermaid
flowchart LR
  Browser["AD_frontend.html + AD_main.js"]
  API["AD_backend.js Express"]
  DB[(MongoDB)]
  Gemini["Google Gemini"]
  Groq["Groq Chat Completions"]

  Browser -->|"JWT + JSON /api"| API
  API --> DB
  API -->|"server-only GEMINI_API_KEY"| Gemini
  API -->|"server-only GROQ_API_KEY"| Groq
  Gemini --> API
  Groq --> API
  API -->|"AiLog + AnalyticsEvent"| DB
```

ASCII equivalent:

```
[Browser catalogue UI]
        |  Bearer JWT, no provider keys
        v
[Express: auth, catalogue, cart checkout, seller, admin, AI]
        |                          |                 |
        v                          v                 v
   [MongoDB]              [Gemini generateContent] [Groq chat/completions]
 users, products,              log tokens/latency/success
 orders, events, AiLog
```

## Implementation notes

### File layout

Assessment constraint: three application files only.

- `AD_backend.js` — HTTP server, Mongoose models, middleware, seed, aggregations, provider clients
- `AD_frontend.html` — structure and responsive CSS; mounts `AD_main.js`
- `AD_main.js` — hash-routed SPA (catalogue first)

Supporting project files: `package.json`, `.env.example`, `.gitignore`, `README.md`, `TECHNICAL_OVERVIEW.md`, and `AD_backend.test.js` (unit checks for pure business rules).

### Roles

| Role | Registration | Sign-in | Capabilities |
| --- | --- | --- | --- |
| CUSTOMER | Dedicated form | Dedicated form | Catalogue, detail, cart, wishlist, checkout, orders, profile, assistant |
| SELLER | Dedicated form (starts on Free plan) | Dedicated form | Store, products, inventory, fulfilment, analytics, plan switch |
| ADMIN | Seeded only | Dedicated admin form | Accounts, holds, marketplace, metrics, AI usage |

JWT payload is `{ sub, role }`. Route middleware checks both authentication and role. The UI hides workspaces that do not match the signed-in role.

### Hold enforcement

- Admin can hold a **seller account** or a **product**.
- Holding a seller sets `User.status = HELD` and denormalises `Product.sellerStatus = HELD`.
- Public `GET /api/products` and cart/checkout require `onHold = false` and `sellerStatus = ACTIVE`.
- Held sellers receive `403` on create/update product, store edits, plan changes, and fulfilment updates.
- Held customers cannot checkout.

### Plans

| Plan | Products | Variants / product | Images | Analytics window |
| --- | --- | --- | --- | --- |
| Free | 6 | 2 | 2 | 7 days |
| Growth | 40 | 8 | 6 | 90 days |

Limits are enforced in seller APIs and surfaced in the seller workspace. Switching down fails if current catalogue exceeds the target plan.

### Checkout and concurrency

1. Per-customer in-process lock serialises overlapping checkout requests from the same account.
2. Unique index on `{ customerId, idempotencyKey }` returns the original order on replay (HTTP 200, `replay: true`).
3. Stock is decremented with `findOneAndUpdate` + `arrayFilters` requiring `stock >= qty`.
4. If a later line fails, previously reserved quantities are incremented back.
5. Purchase analytics events are written only after the order document is created.
6. The frontend generates a fresh idempotency key per checkout attempt and reuses it only for retries of that same attempt, preventing double-submit oversell while still allowing legitimate repeat orders.

MongoDB replica-set multi-document transactions are not required; stock mutation is atomic per variant.

### Analytics

`AnalyticsEvent` types: `impression`, `detail_view`, `cart_add`, `wishlist_add`, `purchase`.

- Impressions: recorded when catalogue cards load
- Detail views: recorded on product fetch (non-seller/admin)
- Cart / wishlist: recorded on those actions
- Purchase: recorded at successful checkout (and seed orders)

Seller and admin dashboards run MongoDB aggregations over `from`/`to`. Free-plan sellers cannot query beyond seven days (`parseRange` clamps).

Product-level rows include impressions, views, cart adds, wishlist adds, orders, units, revenue, conversion (orders/impressions), view-to-cart, stock, and low-stock variants.

### AI product assistant

- Context is a JSON snapshot of **live, non-held** catalogue fields (name, description, specs, variants, prices, stock).
- System prompt forbids inventing missing specs and instructs the model to answer only from catalogue data.
- Client sends chat history for follow-ups and comparisons.
- Provider is chosen in the UI (`gemini` or `groq`); the selected provider is tried first and the other provider is used as fallback on failure/missing key/rate limit.
- Each provider attempt writes `AiLog`: provider, model, token counts, success/failure, HTTP status, latency, timestamp.
- In-memory token bucket rate-limits assistant calls; provider `429` is passed through when no fallback succeeds.

Keys remain in process environment on the server.

## Error handling

| Situation | Behaviour |
| --- | --- |
| Validation | `400` with field message |
| Auth / role | `401` / `403` |
| Held resource | `403` or `409` / hidden from catalogue |
| Duplicate checkout key | Existing order, no second stock decrement |
| Insufficient stock | `409`, rollback of earlier lines |
| Duplicate email / SKU | Mongo `11000` surfaced as error |
| Missing AI keys | `503` |
| Provider or DB failure | `502`/`500` JSON `{ error }`, no silent writes |

The Express error middleware never leaks stack traces to the client.

## Known limitations

- Single Node process lock is not cluster-wide; horizontal scale would need Redis or Mongo-based locks.
- Image hosting uses remote placeholder URLs (`picsum.photos`), not an object store.
- Plan “upgrade” does not collect payment; it only switches capability flags.
- Assistant context is the full live catalogue (fine for the seeded size; would need retrieval for large inventories).
- Hash routing (`#/`) is used so the static app works behind a single Express static server without extra rewrite rules.
- `npm test` covers pure business rules (no DB). End-to-end API checks still require a running MongoDB and are listed as manual curl/UI checks in `README.md`.

## AI tool disclosure

This assessment codebase was authored with assistance from **Cursor Grok 4.6** (Cursor Grok Build) inside Cursor, and then audited/completed in this workspace with assistance from **OpenCode (Big Pickle model)**. The assistants:

- Scaffolded and refined `AD_backend.js`, `AD_main.js`, `AD_frontend.html`, `package.json`, `.env.example`, `README.md`, and this document from the written brief
- Used public documentation patterns for Gemini `generateContent` and Groq OpenAI-compatible chat completions
- Did **not** embed real API keys, JWT secrets, or production passwords
- Did **not** copy a third-party Anibros internal spec beyond the user-supplied requirements

Human review is still required before any production deployment: rotate `JWT_SECRET`, set real provider keys locally, and run MongoDB with authentication.
