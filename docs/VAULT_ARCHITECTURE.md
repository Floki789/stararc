# StarArc Cloud Vault — Architecture, Privacy & Hosting

## Hosting Region & Compliance (nDSG / DSGVO)
- **Primary Hosting Region:** Switzerland / European Union (CH/EU, e.g. Heroku EU `eu` / Frankfurt or Swiss cloud region).
- **Compliance:** Swiss Federal Act on Data Protection (nDSG) and EU GDPR (DSGVO).
- **Zero-Knowledge Guarantee:** All encryption and decryption occur exclusively in the user's browser using WebCrypto (`AES-256-GCM`, `PBKDF2-SHA256` 600,000 iterations). StarArc stores only opaque ciphertext and non-secret envelope headers (`formatVersion`, `kdf`, `wrappedDekByPassword`, `wrappedDekByRecovery`, `iv`, `compression`). Passwords, KEKs, DEKs, and recovery keys never leave the user's device.
- **No Payload Logging:** Vault request/response bodies and ciphertexts are never written to application logs.

## Database Schema (`production_changes/022_vault_blobs.sql`)
- `vault_blobs`: 1 current encrypted snapshot per `user_id` (`REFERENCES auth_users(id) ON DELETE CASCADE`).
- `vault_blob_history`: Rolling history of the 5 most recent prior encrypted snapshots per `user_id` (`REFERENCES auth_users(id) ON DELETE CASCADE`).
- Deleting a user account (`auth_users`) automatically cascades and deletes both `vault_blobs` and `vault_blob_history`.

## Subscription & Retention Policy
- **Nova / Galaxy (active, trialing, or within grace):** Full read & write access (`GET`, `PUT`, `DELETE`, `history`, `restore`).
- **Canceled / Expired Subscription (≤ 90 days):** Read-only access (`GET /api/vault`, `GET /api/vault/meta`, `GET /api/vault/history`, and `DELETE /api/vault` allowed; `PUT /api/vault` and `POST /api/vault/history/:id/restore` return `403 VAULT_READ_ONLY`). Users can export their data at any time.
- **After 90 days:** Vault and history are scheduled for permanent deletion, preceded by an email reminder 14 days prior (day 76 after cancellation).
- **Free (never subscribed):** `403 VAULT_PLAN_REQUIRED`.

## API Endpoints (`/api/vault`)
- `GET /api/vault/meta` — Lightweight ETag/version check (`{ exists, etag, snapshotVersion, updatedAt, sizeBytes, accessMode }`).
- `GET /api/vault` — Returns `{ header, ciphertext, etag, snapshotVersion, sizeBytes, updatedAt, accessMode }` or `{ vault: null, accessMode }`.
- `PUT /api/vault` — Atomic optimistic locking via `If-Match: <etag>` or `If-None-Match: *` (first upload). Returns `409 VAULT_CONFLICT` with current vault on mismatch. Enforces 10 MB body limit and 30/min PUT rate limit.
- `DELETE /api/vault` — Permanently deletes current vault and history.
- `GET /api/vault/history` — Lists up to 5 previous versions.
- `POST /api/vault/history/:id/restore` — Atomically restores a previous version and archives the current version.
