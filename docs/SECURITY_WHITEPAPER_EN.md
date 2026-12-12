# StarArc Security Whitepaper

**Version 2.0 — December 2026**

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Design Philosophy](#2-design-philosophy)
3. [System Architecture](#3-system-architecture)
4. [Cryptographic Standards](#4-cryptographic-standards)
5. [Zero-Knowledge Cloud Vault (Envelope Encryption)](#5-zero-knowledge-cloud-vault-envelope-encryption)
6. [Passwordless Authentication & Token Lifecycle](#6-passwordless-authentication--token-lifecycle)
7. [Client-Side Storage & Key Lifecycle](#7-client-side-storage--key-lifecycle)
8. [Stateless Proxies & Privacy Boundaries](#8-stateless-proxies--privacy-boundaries)
9. [Transport, Database & Infrastructure Security](#9-transport-database--infrastructure-security)
10. [Data Retention, GDPR & Swiss nDSG](#10-data-retention-gdpr--swiss-ndsg)
11. [Known Limitations and Transparency](#11-known-limitations-and-transparency)

---

## 1. Executive Summary

The StarArc / Spaceship platform employs a **Local-First Single Page Application (`Spaceship`)** paired with a **slim Headless Backend API (`StarArc`)** designed around cryptographic data minimization:

- **Local-First by Default (`Free` tier):** All financial, portfolio, and planning records live locally in the user's browser (`IndexedDB`) with zero server account or cloud database required.
- **Zero-Knowledge Cloud Vault (`Nova` / `Galaxy` tiers):** When Cloud Vault Sync is enabled, Spaceship compresses and encrypts the user's entire workspace client-side into a single **AES-256-GCM** encrypted blob using the browser-native Web Crypto API (`crypto.subtle`) and **PBKDF2-SHA-256 (600,000 iterations)**. The StarArc server stores only ciphertext plus sync metadata (`ETag`, size, timestamps) and has no technical ability to decrypt user data.
- **Passwordless Authentication:** Accounts authenticate via time-limited **6-digit Email OTP codes** (HMAC-SHA256 with mandatory production server pepper), **rotating 90-day refresh tokens** delivered in `HttpOnly; Secure; SameSite=Strict` cookies, and **ES256-signed Plan-JWTs** held in memory.
- **Zero Financial Tables on the Server:** The StarArc PostgreSQL database stores only minimal auth, billing, and encrypted vault blob tables (`auth_users`, `auth_otp_codes`, `auth_refresh_tokens`, `billing_subscriptions`, `stripe_webhook_events`, `vault_blobs`, `vault_blob_history`).

---

## 2. Design Philosophy

### Privacy & Security by Design
1. **No server-side plaintext wealth database:** Financial holdings, net worth, budgets, real estate, family members, and vault inventories never exist as relational rows on any server.
2. **Minimal server trust:** Even full read access to the StarArc database exposes only opaque AES-256-GCM vault ciphertexts and minimal account/subscription records (`email_normalized`, `locale`, Stripe IDs, plan status).
3. **Browser-native cryptography only:** All encryption, decryption, key generation, and key wrapping execute exclusively via `window.crypto.subtle` with zero third-party JS cipher implementations.
4. **Explicit privacy boundaries for external services:** Market data proxies are stateless and anonymous; AI document scanning is strictly opt-in, consent-gated, and memory-only; Bitcoin xPub/address lookups execute directly from the client browser.

---

## 3. System Architecture

```text
┌──────────────────────────────────────────────────────────────────────┐
│                     User Browser (Spaceship SPA)                     │
│  • Local-First IndexedDB store (all wealth & planning data)          │
│  • Web Crypto API (AES-256-GCM, PBKDF2-SHA-256 600k iterations)      │
│  • Plan-JWT in memory; optional opt-in device key (default: OFF)     │
│  • Direct client-side Mempool/Esplora lookups for Bitcoin xPubs      │
└───────────────────────────────┬──────────────────────────────────────┘
                                │ HTTPS / TLS 1.2+ (HSTS preload)
                                ▼
┌──────────────────────────────────────────────────────────────────────┐
│               StarArc Headless API (api.stararc.one)                 │
│  • /v1/auth        — 6-digit Email OTP, HttpOnly Refresh Cookie,     │
│                      ES256 Plan-JWT, DELETE /v1/auth/account         │
│  • /v1/billing     — Stripe Checkout & Customer Portal               │
│  • /v1/webhooks    — Signed, idempotent Stripe webhooks              │
│  • /api/vault      — Zero-Knowledge Encrypted Vault Blob (≤ 10 MB,   │
│                      ETag If-Match locking, 5 history snapshots)     │
│  • /api/market     — Stateless cached EODHD / FX / Metals / BTC BFF  │
│  • /api/document   — Optional consent-gated, memory-only Vision scan │
└───────────────────────────────┬──────────────────────────────────────┘
                                │ TLS (rejectUnauthorized: true + CA)
                                ▼
┌──────────────────────────────────────────────────────────────────────┐
│                    PostgreSQL (Heroku EU — Ireland)                  │
│  auth_users | auth_otp_codes | auth_refresh_tokens |                 │
│  billing_subscriptions | stripe_webhook_events |                     │
│  vault_blobs | vault_blob_history | schema_migrations                │
└──────────────────────────────────────────────────────────────────────┘
```

---

## 4. Cryptographic Standards

| Component | Algorithm / Mechanism | Parameters & Properties |
|---|---|---|
| Vault payload encryption | **AES-256-GCM** | Authenticated encryption, 12-byte random IV, 128-bit auth tag |
| Password / Recovery KEK derivation | **PBKDF2-SHA-256** | **600,000 iterations**, random salt per key slot |
| Recovery Key | **CSPRNG Base32** | 128-bit random recovery key generated client-side |
| Plan & Entitlement JWT | **ES256 (ECDSA P-256)** | Asymmetric signing (`iss: 'stararc'`, `aud: 'spaceship'`), verifiable offline with embedded public key |
| Email OTP storage | **HMAC-SHA-256** | 6-digit CSPRNG code + mandatory production `OTP_PEPPER` (≥ 32 chars), 10-minute TTL, atomic max 5 attempts |
| Refresh token storage | **SHA-256** | 48-byte CSPRNG opaque token, single-use rotating family, 90-day TTL, replay-detection revokes family |
| Client crypto engine | **Web Crypto API** | Native `crypto.subtle` hardware-accelerated browser implementation |

---

## 5. Zero-Knowledge Cloud Vault (Envelope Encryption)

Spaceship uses two-tier envelope encryption to separate the user's password/recovery key from the Data Encryption Key (DEK):

```text
Vault Password / 128-bit Base32 Recovery Key
    │
    ▼ PBKDF2-SHA-256 (600,000 iterations, random salt)
KEK (256-bit Key Encryption Key — ephemeral, never stored)
    │
    ▼ AES-256-GCM key wrap/unwrap
DEK (256-bit Data Encryption Key — never sent to server in plaintext)
    │
    ▼ AES-256-GCM over compressed workspace snapshot
Encrypted Vault Blob (≤ 10 MB) + Structured Header → PUT /api/vault
```

### Vault Protocol Safeguards
- **Optimistic Concurrency Control:** Every `PUT /api/vault` requires HTTP `If-Match` (existing vault) or `If-None-Match: *` (initial creation), preventing silent multi-device overwrites (`409 Conflict` returns current ETag & blob for client-side merge).
- **Encrypted Version History:** Up to **5 previous encrypted blobs** are retained in `vault_blob_history` (`GET /api/vault/history`, `POST /api/vault/history/:id/restore`) to recover from accidental edits without exposing plaintext.
- **No-Cache Enforcement:** All `/api/vault` responses enforce `Cache-Control: no-store`.
- **Zero Ciphertext Logging:** Error handlers never log request bodies or vault payloads.
- **Decompression Bomb Protection:** Client-side gzip decompression enforces a strict upper byte limit before JSON parsing.

---

## 6. Passwordless Authentication & Token Lifecycle

1. **OTP Request (`POST /v1/auth/otp/request`):**
   - Generates a cryptographically random 6-digit code (`crypto.randomInt`), stores only `HMAC-SHA256(OTP_PEPPER, email + code)` in `auth_otp_codes` with a 10-minute expiry.
   - Enforces per-email and per-IP sliding-window request limits.
   - Returns a uniform `200 OK` response in `login` mode to prevent account/email enumeration.
   - Delivers the code via **Hostpoint SMTP** (Switzerland) in the user's locale (`de`/`en`). OTP codes are never printed to application logs.
2. **OTP Verification (`POST /v1/auth/otp/verify`):**
   - Protected by a dedicated rate limiter (`OTP_VERIFY_RATE_LIMITED`).
   - Enforces an **atomic SQL attempt limit** (max 5 attempts) to eliminate concurrent brute-force races.
   - Issues:
     - An **ES256-signed Plan-JWT** (`plan`: `free` | `nova` | `galaxy`, `status`, `entitlements`, `currentPeriodEnd`) returned in JSON and held in browser memory.
     - A **rotating 90-day refresh token** set as an **`HttpOnly; Secure; SameSite=Strict`** cookie (`stararc_refresh`, scoped to `Path=/v1/auth`), inaccessible to JavaScript/XSS.
3. **Token Refresh & Reuse Detection (`POST /v1/auth/refresh`):**
   - Reads `stararc_refresh` from the `HttpOnly` cookie, verifies its SHA-256 hash in `auth_refresh_tokens`, rotates to a new token, and marks the previous token consumed.
   - Reuse of an already-rotated/revoked token invalidates the entire token family.
4. **Logout & Account Deletion:**
   - `POST /v1/auth/logout` revokes the refresh token in PostgreSQL and clears the `stararc_refresh` cookie.
   - `DELETE /v1/auth/account` permanently deletes `auth_users` and cascades across `auth_refresh_tokens`, `billing_subscriptions`, `vault_blobs`, and `vault_blob_history`.

---

## 7. Client-Side Storage & Key Lifecycle

- **Volatile Memory Default:** By default (`rememberOnDevice = false`), the unwrapped Vault DEK and ES256 Plan-JWT remain exclusively in volatile JavaScript memory and are cleared when the tab closes.
- **Optional Opt-In Device Remembering:** Users who explicitly opt in to `rememberOnDevice` allow the browser to retain a local non-extractable WebCrypto key handle in IndexedDB for convenience on trusted personal devices. This option defaults to **off**.
- **No Refresh Tokens in `localStorage`:** Refresh credentials live in the server-set `HttpOnly; Secure; SameSite=Strict` cookie.

---

## 8. Stateless Proxies & Privacy Boundaries

### Market Data Proxies (`/api/market/*`)
- Fetches securities quotes/search (EODHD), FX rates (ExchangeRate-API), precious metal spot prices (MetalpriceAPI), and Bitcoin prices via stateless, rate-limited endpoints with bounded in-memory TTL caches and strict upstream timeouts.
- Zero user identifiers, account IDs, or portfolio holdings are passed to market-data upstream APIs.

### Optional AI Document Scanner (`/api/document/analyze`)
- **Strictly Opt-In & Consent-Gated:** Requests without explicit `privacyCheckPassed === 'true'` are rejected with HTTP `400 PRIVACY_CONSENT_REQUIRED`.
- **Memory-Only Processing:** Uploaded cropped statement images are handled via `multer.memoryStorage()` (max 10 MB), validated via magic bytes / `sharp` image decoding, forwarded to OpenAI Vision with a strict timeout (`OPENAI_TIMEOUT_MS`), and immediately discarded from memory.
- **Zero Server Persistence:** Zero files are ever written to server disk or stored in PostgreSQL. Responses carry `Cache-Control: no-store`.

### Client-Side Bitcoin Balance Lookups
- Bitcoin xPub derivation and address balance queries execute **exclusively client-side** in the Spaceship browser against Mempool.space or a user-configured Esplora endpoint. StarArc servers never receive, process, or log user xPubs or derived Bitcoin addresses.

---

## 9. Transport, Database & Infrastructure Security

- **HTTPS Enforcement & Host Allowlist:** Production requests over plain HTTP are redirected (`301`) only when `Host` matches the explicit `ALLOWED_HOSTS` allowlist (preventing Host-header open redirects); invalid hosts receive `400 INVALID_HOST`.
- **HSTS:** `Strict-Transport-Security: max-age=31536000; includeSubDomains; preload`.
- **Strict API Helmet Headers:** `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `X-Frame-Options`.
- **Origin-Restricted CORS:** Explicit origin allowlist (`STARARC_ALLOWED_ORIGINS`); `credentials: true` is enabled **only** on `/v1/auth/*` (for the `HttpOnly` refresh cookie), while `/api/vault`, `/api/market`, `/api/document`, and `/v1/billing` use `credentials: false`.
- **PostgreSQL TLS Verification:** Production database connections enforce `ssl: { rejectUnauthorized: true }` using configured CA certificates (`DATABASE_SSL_CA` / `PGSSLROOTCERT`) and fail fast if `DATABASE_URL` is missing.
- **SQL Injection Prevention:** 100% parameterized queries (`$1, $2, ...`) via `pg`; idempotent transactional migrations tracked in `schema_migrations` with SHA-256 checksums.
- **Startup Fail-Fast:** Production startup validates mandatory secrets (including `OTP_PEPPER` ≥ 32 characters) before accepting traffic.

---

## 10. Data Retention, GDPR & Swiss nDSG

- **EU & Swiss Core Infrastructure:** API and PostgreSQL are hosted on **Heroku EU (Ireland)**; transactional auth & retention emails are sent via **Hostpoint SMTP (Switzerland)**.
- **90-Day Read-Only Cloud Vault Retention:** When a paid `Nova` or `Galaxy` subscription ends (or after a 7-day `past_due` grace window expires), the encrypted Cloud Vault transitions to **read-only mode for 90 days**, allowing the user to export local backups or resubscribe.
  - At **day 76** (14 days before deletion), an automated retention sweep — coordinated across multi-dyno instances via a PostgreSQL advisory lock (`pg_try_advisory_lock`) — sends a localized (`de`/`en`) deletion warning email.
  - Permanent purge executes only after both the 90-day retention period and the 14-day post-warning guard have elapsed.
- **Immediate Self-Service Erasure (GDPR Art. 17 / Swiss nDSG):**
  - `DELETE /api/vault` immediately deletes the user's encrypted Cloud Vault and all 5 history versions.
  - `DELETE /v1/auth/account` immediately deletes the user account and cascades across refresh tokens, subscription rows, and all vault blobs.
- **Statutory Invoice Retention:** Billing records in Stripe remain subject to statutory 10-year commercial accounting retention (Swiss Code of Obligations Art. 958f).

---

## 11. Known Limitations and Transparency

1. **Web-Delivered Client Code:** As with any web-based end-to-end encrypted application, the browser executes JavaScript delivered over HTTPS. Mitigations include strict TLS/HSTS, subresource integrity/CSP, and planned open-source publication of the Spaceship crypto layer.
2. **PBKDF2 vs. Argon2id:** PBKDF2-SHA-256 (600,000 iterations) is used because it is natively supported across all browsers in `crypto.subtle` without external WASM/JS dependencies. Strong vault passwords and the 128-bit recovery key mitigate offline brute-force risk.
3. **Local Browser Plaintext (IndexedDB) & Optional `rememberOnDevice`:** Because Spaceship is local-first, local browser storage on the user's device relies on OS/browser device security unless local encryption / AppLock is enabled; users on shared devices should keep `rememberOnDevice` disabled and clear local data after use.
4. **External Opt-In Services:** Using the optional AI Document Scanner sends the user-cropped image (memory-only, no server retention) to OpenAI Vision; direct Bitcoin lookups reveal the user's IP and queried addresses to the configured Mempool/Esplora server unless routed through a user-owned node.

---

## Contact

For security questions or responsible vulnerability disclosure, contact **info@stararc.one**.
