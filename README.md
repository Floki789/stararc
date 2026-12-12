# StarArc (`api.stararc.one` / `stararc.one`)

Headless authentication, Stripe billing, Zero-Knowledge Cloud Vault, and stateless market/document proxy backend for the **StarArc / Spaceship** local-first personal finance platform, alongside the `stararc.one` static marketing & legal frontend.

- **Spaceship (`app.stararc.one` / `spaceship.stararc.one`)** — Local-first React SPA storing financial data locally in IndexedDB and communicating exclusively with `stararc/backend`.
- **StarArc Backend (`api.stararc.one`)** — Single consolidated headless API:
  - Passwordless 6-digit Email OTP auth + rotating 90-day `HttpOnly; Secure; SameSite=Strict` refresh cookies + ES256-signed Plan-JWTs (`/v1/auth`)
  - Stripe Checkout, Customer Portal & Webhook sync for canonical `free` / `nova` / `galaxy` plans (`/v1/billing`, `/v1/webhooks`)
  - Zero-Knowledge client-side encrypted Cloud Vault blob storage with ETag optimistic locking, 5-version history, and 90-day read-only retention (`/api/vault`)
  - Stateless cached market-data proxies for securities, FX, precious metals, and Bitcoin spot prices (`/api/market`)
  - Optional consent-gated, stateless memory-only OpenAI Vision document analysis proxy (`/api/document`)
- **StarArc Frontend (`stararc.one`)** — Marketing landing page, pricing (`Free` / `Nova` / `Galaxy`), and legal/security pages (`frontend/`).

---

## Tech Stack

| Layer | Technology |
|---|---|
| **Backend** | Node.js, Express, TypeScript (strict), PostgreSQL (`pg` with TLS cert verification in prod), `helmet`, `express-rate-limit`, `multer` (`memoryStorage`), `sharp` |
| **Auth & Crypto** | Passwordless 6-digit Email OTP (HMAC-SHA256 + `OTP_PEPPER`), rotating 90d refresh tokens (`HttpOnly; Secure; SameSite=Strict` cookie, SHA-256 hashed in DB), ES256 Plan-JWT (`jsonwebtoken`) |
| **Client-Side Vault Crypto** | Web Crypto API (`crypto.subtle`) in Spaceship — AES-256-GCM + PBKDF2-SHA-256 (600,000 iterations), 128-bit Base32 recovery key, optional opt-in `rememberOnDevice` (default `false`) |
| **Payments** | Stripe Checkout, Billing Portal, signed Webhooks (`stripe`) |
| **Email** | Nodemailer via Hostpoint SMTP in production (safe console/Ethereal transport in dev, never logging OTP codes) |
| **Market & Optional AI** | EODHD API, ExchangeRate-API, MetalpriceAPI, optional consent-gated OpenAI Vision (`openai`) |
| **Frontend (`frontend/`)** | React 18, TypeScript, Vite, Tailwind CSS, Framer Motion, React Router v6, ESLint |
| **Hosting** | Heroku EU (Ireland), PostgreSQL |

---

## Repository Structure

```text
stararc/
├── backend/
│   ├── src/
│   │   ├── app.ts                  # Express app factory, HTTPS Host allowlist, Helmet CSP, CORS, mounted routers
│   │   ├── database/
│   │   │   └── connection.ts       # PostgreSQL pool (enforced TLS rejectUnauthorized: true in prod)
│   │   ├── middleware/
│   │   │   ├── planAuth.ts         # ES256 Plan-JWT verification (required & optional)
│   │   │   ├── notFound.ts         # JSON 404 handler ({ error, code })
│   │   │   └── errorHandler.ts     # Centralized error handler ({ error, code })
│   │   ├── routes/
│   │   │   ├── v1Auth.ts           # /v1/auth (OTP, refresh cookie, logout, account delete)
│   │   │   ├── v1Billing.ts        # /v1/billing (checkout, confirm, Stripe portal)
│   │   │   ├── v1Webhooks.ts       # /v1/webhooks/stripe (raw body signature verification)
│   │   │   ├── vault.ts            # /api/vault (10 MB limit, ETag locking, history, delete)
│   │   │   ├── market.ts           # /api/market (securities, search, FX, metals, BTC price)
│   │   │   └── document.ts         # /api/document (memory-only consent-gated analyze & enrich)
│   │   ├── services/               # headlessAuthService, headlessBillingService, planJwtService,
│   │   │                           # vaultService, vaultRetentionService, emailService,
│   │   │                           # eodhdService, exchangeRateService, metalPriceService,
│   │   │                           # bitcoinPriceService, documentAnalysisService
│   │   ├── utils/                  # allowedOrigins, boundedCache, marketErrors
│   │   └── __tests__/              # Jest API & unit test suites
│   ├── database/
│   │   └── migrations/
│   │       ├── run-migrations.js   # Consolidated idempotent runner with schema_migrations & SHA-256 checksums
│   │       └── production_changes/ # 021_headless_auth_billing.sql, 022_vault_blobs.sql, 023_auth_user_locale.sql
│   ├── .env.example
│   ├── jest.config.js
│   ├── tsconfig.json
│   └── package.json
├── frontend/                       # Marketing & legal SPA (Vite + React + TS + ESLint)
├── docs/                           # Architecture & security whitepapers
├── AGB.txt                         # Terms & Conditions (DE / EN)
├── Datenschutz.txt                 # Privacy Policy (DE, GDPR / Swiss nDSG)
├── Procfile                        # web: cd backend && node dist/app.js
└── package.json                    # Monorepo root workspaces & scripts
```

---

## Active Scripts

### Root (`stararc/package.json`)

```bash
npm run install:all   # Install root and backend dependencies
npm run dev           # Start backend in watch mode (ts-node / nodemon, port 3004)
npm run build         # Compile backend TypeScript (backend/dist/)
npm run start         # Run compiled backend (node dist/app.js)
npm run test          # Run backend Jest test suite
npm run migrate       # Run idempotent PostgreSQL headless migrations
```

### Backend (`stararc/backend/package.json`)

```bash
cd backend
npm run dev           # nodemon --exec ts-node src/app.ts
npx tsc --noEmit      # Strict TypeScript typecheck
npm run build         # Compile TypeScript to dist/
npm run start         # Start dist/app.js
npm run migrate       # node database/migrations/run-migrations.js
npx jest --no-cache   # Run all Jest test suites
```

### Frontend (`stararc/frontend/package.json`)

```bash
cd frontend
npm run dev           # Start Vite dev server
npx tsc --noEmit      # TypeScript typecheck
npm run lint          # ESLint (--max-warnings 0)
npm run build         # tsc && vite build
```

---

## Active API Routes

| Prefix | Endpoints | Purpose |
|---|---|---|
| **Health** | `GET /v1/health`, `GET /health` | Service liveness check |
| **`/v1/auth`** | `POST /otp/request`, `POST /otp/verify`, `POST /refresh`, `POST /logout`, `DELETE /account` | Passwordless 6-digit Email OTP login, rotating 90d `HttpOnly` refresh cookie, ES256 Plan-JWT issuance, self-service cascading account deletion |
| **`/v1/billing`** | `POST /checkout`, `POST /checkout/confirm`, `POST /portal` | Stripe Checkout for `nova`/`galaxy`, checkout confirmation, Billing Portal |
| **`/v1/webhooks`** | `POST /stripe` | Signature-verified, idempotent Stripe webhook handler (`stripe_webhook_events`) |
| **`/api/vault`** | `GET /meta`, `GET /`, `PUT /`, `DELETE /`, `GET /history`, `POST /history/:id/restore` | Zero-Knowledge encrypted vault blob (max 10 MB, `If-Match`/`If-None-Match` ETag locking, 5-version history, `Cache-Control: no-store`, self-service delete) |
| **`/api/market`** | `GET /prices/health`, `GET /search`, `GET /prices/current/:symbol`, `GET /prices/quote/:symbol`, `GET /prices/metal/:symbol`, `GET /prices/performance/:symbol`, `GET /prices/historical/:symbol`, `POST /prices/batch`, `POST /prices/batch-with-performance`, `GET /prices/:symbol`, `GET /fx`, `GET /fx/supported`, `GET /metals`, `GET /bitcoin/price`, `POST /bitcoin/convert` | Stateless bounded-cache proxies for EODHD securities, FX rates, precious metals, and BTC prices (zero static fallback) |
| **`/api/document`** | `POST /analyze`, `POST /enrich` | Optional consent-gated (`privacyCheckPassed === 'true'`), memory-only OpenAI Vision statement parser + EODHD position enrichment |

> **Bitcoin Self-Custody Privacy:** xPub and Bitcoin address balance lookups are performed directly client-side in Spaceship against Mempool.space or a user-configured Esplora endpoint — never through `stararc/backend`.

---

## Database Migrations

Run the consolidated, transactional migration runner:

```bash
npm run migrate
# equivalent to:
node backend/database/migrations/run-migrations.js
```

It creates and tracks `schema_migrations` with SHA-256 checksum verification and applies the ordered headless manifest from `backend/database/migrations/production_changes/`:
1. `021_headless_auth_billing.sql` — `auth_users`, `auth_otp_codes`, `auth_refresh_tokens`, `billing_subscriptions`, `stripe_webhook_events`
2. `022_vault_blobs.sql` — `vault_blobs`, `vault_blob_history` (with `ON DELETE CASCADE` from `auth_users`)
3. `023_auth_user_locale.sql` — `auth_users.locale` (`'de'` / `'en'`)

---

## Environment Variables

See [`backend/.env.example`](backend/.env.example) for the full, up-to-date list:
- **Core & DB:** `NODE_ENV`, `PORT`, `DATABASE_URL`, `DATABASE_SSL_CA` / `PGSSLROOTCERT`
- **Auth & Signing:** `STARARC_JWT_PRIVATE_KEY` (ES256 ECDSA P-256 PEM), `STARARC_JWT_KID`, `OTP_PEPPER` (mandatory ≥ 32 chars in production)
- **Origins & Host Guard:** `STARARC_ALLOWED_ORIGINS`, `SPACESHIP_URL`, `ALLOWED_HOSTS`
- **Stripe:** `STRIPE_MODE`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_NOVA_YEARLY`, `STRIPE_PRICE_GALAXY_YEARLY`
- **Email (Hostpoint SMTP):** `EMAIL_TRANSPORT`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `FROM_EMAIL`
- **Market & Optional Document Scan:** `EODHD_API_TOKEN`, `EXCHANGE_RATE_API_KEY`, `EXCHANGE_RATE_API_URL`, `METAL_PRICE_API_KEY`, `OPENAI_API_KEY`, `OPENAI_TIMEOUT_MS`

---

## Canonical Subscription Plans

| Plan | Price | Scope & Entitlements |
|---|---|---|
| **Free** | `$0` | Local-first browser storage (IndexedDB), starter portfolio limits, no Cloud Vault Sync, no mortgages, no AI document scanner |
| **Nova** | `$190 / year` | Zero-Knowledge Cloud Vault Sync (`byo_sync`, `encrypted_backup`), `mortgages`, optional `document_scanner`, expanded family & portfolio limits |
| **Galaxy** | `$390 / year` | All Nova entitlements + `unlimited_family`, `unlimited_portfolio`, `unlimited_securities`, `priority_support` |

After a paid subscription expires, any existing Cloud Vault enters a **90-day read-only retention period** with a localized **14-day deletion warning email** (sent from day 76) before automated cleanup (guarded by a PostgreSQL advisory lock). Users can also immediately delete their Cloud Vault (`DELETE /api/vault`) or entire account (`DELETE /v1/auth/account`) at any time.

---

## Documentation

- [docs/VAULT_ARCHITECTURE.md](docs/VAULT_ARCHITECTURE.md) — Zero-Knowledge Cloud Vault v2 protocol, ETag locking & retention design
- [docs/SECURITY_WHITEPAPER_EN.md](docs/SECURITY_WHITEPAPER_EN.md) — Current security & cryptographic architecture whitepaper (EN)
- [AGB.txt](AGB.txt) — Terms & Conditions (DE / EN)
- [Datenschutz.txt](Datenschutz.txt) — Privacy Policy (DE, GDPR / Swiss nDSG)
