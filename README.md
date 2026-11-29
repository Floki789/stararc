# StarArc (`stararc.one`)

Marketing site, authentication, onboarding, and Stripe billing portal for the **StarArc / Spaceship** privacy-first personal finance platform.

- **StarArc** (`stararc.one`) — Landing page, user registration & email verification, TOTP 2FA, Stripe subscriptions, Zero-Knowledge key setup, and cross-app SSO handoff.
- **Spaceship** (`spaceship.stararc.one`) — Separate financial planning & wealth management application holding encrypted user financial data.

## Tech Stack

| Layer | Technology |
|---|---|
| **Frontend** | React 18, TypeScript, Vite, Tailwind CSS, Framer Motion, React Router v6, Lucide & Heroicons |
| **Backend** | Node.js, Express, TypeScript, PostgreSQL (`pg`), `express-validator`, `helmet`, `express-rate-limit` |
| **Auth & Security** | JWT, BCrypt, TOTP 2FA (`speakeasy` + `qrcode`), Cloudflare Turnstile, cross-app JWT (5 min) |
| **Client-Side Crypto** | Web Crypto API (`crypto.subtle`) — AES-256-GCM, PBKDF2-SHA256 (600,000 iterations), 6-word BIP39 recovery |
| **Payments** | Stripe Checkout, Customer Portal, Webhooks (yearly subscriptions + Genesis one-time) |
| **Email & Newsletter** | Nodemailer via Hostpoint SMTP (Ethereal in development), Brevo double opt-in newsletter |
| **Hosting** | Heroku EU (Ireland), PostgreSQL |

## Repository Structure

```
stararc/
├── backend/
│   ├── src/
│   │   ├── app.ts            # Express server, CSP/CORS, static SPA serving in prod
│   │   ├── database/         # PostgreSQL connection pool
│   │   ├── middleware/       # JWT auth, error & 404 handlers
│   │   ├── routes/           # auth, users, stripe, twoFactor, public
│   │   ├── services/         # authService, stripeService, emailService, userEncryptionService
│   │   └── utils/            # encryption, hashing, keygen, Turnstile verification
│   └── database/
│       ├── init.sql
│       └── migrations/       # Schema migrations & production runner
├── frontend/
│   ├── public/               # Static pages (firstinfo_wa.html for /hi/:slug, newsletter)
│   └── src/
│       ├── pages/            # Home, Register, Login, Dashboard, SubscriptionSelection, AuthMethodSelection, SecurityWhitepaper, etc.
│       ├── components/       # Hero sections, PlanCards, 2FA, ZK recovery modals, SpaceshipAccessButton, ApexManagement
│       ├── contexts/         # LanguageContext (de/en), DayModeContext
│       ├── hooks/            # useAuth
│       ├── locales/          # de.json, en.json
│       ├── services/         # stripeService, spaceshipService
│       └── utils/            # clientCrypto.ts, bip39Wordlist.ts
├── docs/                     # Architecture, security whitepapers, setup guides
├── Procfile                  # Heroku web process
└── package.json              # Monorepo workspaces & scripts
```

## Quick Start

```bash
# Install dependencies for root, backend, and frontend
npm run install:all

# Start backend (port 3004) and frontend (port 3003) concurrently
npm run dev

# Build backend (tsc) and frontend (tsc + vite build)
npm run build
```

## Environment Variables

### Backend (`backend/.env`)

```env
NODE_ENV=development
PORT=3004
DATABASE_URL=postgresql://user:password@localhost:5432/stararc

# URLs
FRONTEND_URL=http://localhost:3003
BACKEND_URL=http://localhost:3004
SPACESHIP_URL=http://localhost:3001
SPACESHIP_API_URL=http://localhost:3002

# Auth & Cross-App Secrets
JWT_SECRET=...
JWT_EXPIRATION=7d
CROSS_APP_JWT_SECRET=...
SPACESHIP_HMAC_SECRET=...
STARARC_INTERNAL_SECRET=...

# Encryption Keys
ADMIN_USER_DATA_ENCRYPTION_KEY=...
EMAIL_HASH_SALT=...
DEK_SERVER_SECRET=...
SPACESHIP_AUTH_ENCRYPTION_KEY=...

# Stripe
STRIPE_MODE=test # or 'live'
STRIPE_SECRET_KEY=sk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...
STRIPE_PRICE_SPARK_YEARLY=price_...
STRIPE_PRICE_NOVA_YEARLY=price_...
STRIPE_PRICE_GALAXY_YEARLY=price_...
STRIPE_PRICE_APEX_YEARLY=price_...
STRIPE_NOVA_LAUNCH_PRICE_ID=price_...
STRIPE_NOVA_LAUNCH_PRICE_ID_LIVE=price_...
STRIPE_GALAXY_LAUNCH_PRICE_ID=price_...
STRIPE_GALAXY_LAUNCH_PRICE_ID_LIVE=price_...
STRIPE_GENESIS_PRICE_ID=price_...
STRIPE_GENESIS_PRICE_ID_LIVE=price_...

# Email (Hostpoint SMTP in production; Ethereal auto-used in development)
FROM_EMAIL=noreply@stararc.one
SMTP_HOST=asmtp.mail.hostpoint.ch
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=...
SMTP_PASS=...

# Newsletter (Brevo) & Bot Protection (Cloudflare Turnstile)
BREVO_API_KEY=...
BREVO_NEWSLETTER_LIST_ID=...
TURNSTILE_SECRET_KEY=...
```

### Frontend (`frontend/.env`)

```env
VITE_API_URL=http://localhost:3004
VITE_STRIPE_PUBLISHABLE_KEY=pk_test_...
VITE_TURNSTILE_SITE_KEY=...
```

## Subscription Plans

All recurring plans are billed **yearly** in USD (defined in `backend/src/services/stripeService.ts`):

| Plan | Price | Highlights |
|---|---|---|
| **Free** | \$0 | 1 family member, CHF 500K portfolio limit, up to 7 securities |
| **Spark** | \$90 / year | 2 family members, CHF 1M portfolio limit, up to 12 securities |
| **Nova** | \$190 / year *(Launch: \$95)* | 4 family members, CHF 3M portfolio limit, up to 50 securities |
| **Galaxy** | \$390 / year *(Launch: \$195)* | Unlimited family members, portfolio value, and securities |
| **Apex** | \$1,990 / year | Family offices & advisors, 30+ managed client accounts |
| **Genesis** | \$1,999 one-time | Lifetime Galaxy access + Genesis Hall of Fame |

## Deployment (Heroku EU)

Heroku builds both apps via the root `heroku-postbuild` script (`backend` TypeScript compile + `frontend` Vite bundle) and runs `Procfile` (`web: cd backend && node dist/app.js`), with Express serving `frontend/dist` in production.

## Documentation

- [docs/MANAGEMENT_SUMMARY.md](docs/MANAGEMENT_SUMMARY.md) — Platform overview and metrics (StarArc + Spaceship)
- [docs/LOGIN_METHODS.md](docs/LOGIN_METHODS.md) — Zero-Knowledge vs. legacy Standard Login cryptography
- [docs/SECURITY_WHITEPAPER.md](docs/SECURITY_WHITEPAPER.md) / [docs/SECURITY_WHITEPAPER_EN.md](docs/SECURITY_WHITEPAPER_EN.md) — Public security whitepapers (DE / EN)
- [docs/STRIPE_PRODUCTION_SETUP.md](docs/STRIPE_PRODUCTION_SETUP.md) — Stripe live mode and webhook setup
- [docs/EMAIL_VERIFICATION_SETUP.md](docs/EMAIL_VERIFICATION_SETUP.md) — Hostpoint SMTP email verification setup
- [backend/database/migrations/README.md](backend/database/migrations/README.md) — Database migrations guide
