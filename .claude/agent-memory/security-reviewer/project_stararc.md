---
name: stararc project overview
description: Tech stack, architecture, and security-relevant components of the stararc project
type: project
---

stararc is a two-app SaaS platform for financial planning with client-side encryption (verified against source code, November 2026):

## Architecture

- **StarArc** (`stararc.one`) — Marketing, auth, onboarding, Stripe subscriptions, 2FA, Apex client management
- **Spaceship** (`spaceship.stararc.one`) — Financial planning app with all encrypted user financial data
- **Cross-app communication:** JWT with `CROSS_APP_JWT_SECRET` (5-min expiry)

## Tech Stack (StarArc)

- **Frontend:** React 18 with Vite, TypeScript, Tailwind CSS, Framer Motion, React Router v6
- **Backend:** Express.js (Node.js), TypeScript
- **Database:** PostgreSQL (separate instances per app, Heroku EU Ireland)
- **Auth:** Custom JWT-based auth with BCrypt password hashing, TOTP 2FA (`speakeasy` + `qrcode`), Cloudflare Turnstile on signup
- **Payments:** Stripe Checkout, Customer Portal, and webhooks with signature verification
- **Email & Marketing:** Nodemailer via Hostpoint SMTP (Ethereal in dev); Brevo double-opt-in newsletter
- **UI Libraries:** Tailwind CSS, `lucide-react`, `@heroicons/react`, `framer-motion`, `react-hot-toast`
- **Validation:** `express-validator`
- **Crypto:** Web Crypto API (`crypto.subtle`), no external crypto libraries
- **i18n:** Custom `LanguageContext` with `de.json` / `en.json` locale files

## Security Architecture

- **Encryption:** AES-256-GCM field-level encryption with KEK/DEK envelope encryption
- **KDF:** PBKDF2-SHA-256, 600,000 iterations (matches OWASP 2024 / Bitwarden standard)
- **Active auth mode:** Zero-Knowledge / Privacy Login (`password_zk`) is the only mode offered in onboarding UI (`AuthMethodSelection.tsx`). Standard Login (`wrapped_dek_server`) code remains in backend for legacy accounts only.
- **Recovery:** 6 BIP39 words (~66 bits entropy) for ZK mode, also stored DEK-encrypted in `encrypted_recovery_phrase`
- **Session:** DEK in `sessionStorage` only, 4-hour hard timeout
- **Full details:** See [SECURITY_ARCHITECTURE.md](SECURITY_ARCHITECTURE.md)

## Key Files (StarArc)

- `backend/src/routes/` — API routes (`auth.ts`, `stripe.ts`, `twoFactor.ts`, `users.ts`, `public.ts`)
- `backend/src/middleware/` — JWT auth middleware (`auth.ts`), error & 404 handlers
- `backend/src/services/` — Business logic (`authService.ts`, `stripeService.ts`, `emailService.ts`, `userEncryptionService.ts`)
- `backend/src/utils/` — `secureEncryption.ts`, `secureHashing.ts`, `secureKeyGenerator.ts`, `turnstile.ts`
- `frontend/src/pages/` — React pages (`Home`, `Register`, `Login`, `Dashboard`, `SubscriptionSelection`, `AuthMethodSelection`, `SecurityWhitepaper`, etc.)
- `frontend/src/components/` — Hero sections, `PlanCards`, `SpaceshipAccessButton`, `ApexManagement`, `TwoFactor*`, `ZK*Modal`, `ServerSecurityOverview`, `ArchitectureInfo`
- `frontend/src/services/` — `stripeService.ts`, `spaceshipService.ts`
- `frontend/src/locales/` — `de.json` / `en.json`
- `frontend/src/utils/` — `clientCrypto.ts`, `bip39Wordlist.ts`

## Key Tables (StarArc DB)

- `users` — Auth, `onboarding_step`, `login_method_selected`, `encrypted_alias`, `encrypted_email`, `admin_encrypted_*`, `wrapped_dek`, `wrapped_dek_server`, `wrapped_dek_recovery`, `dek_salt`, `recovery_salt`, `recovery_key_hash`, `encrypted_recovery_phrase`
- `subscription_events` — Stripe webhook event audit log
- Onboarding flow: `registration → subscription_selection → auth_method_selection → completed`

## Key Tables (Spaceship DB)

- `user_family_members` — Encrypted: name, birth_date, relationship; Plain: is_main_person, is_dependent
- `user_profile_completion` — Completion flags per section
- `user_location_settings` — country, currency, timezone, language
- All financial data tables — Field-level encrypted (assets, wallets, vaults, budgets, etc.)

**Why:** Persistent tech stack reference to avoid re-probing in future sessions.
**How to apply:** Use this to immediately understand the security surface when starting new reviews.
