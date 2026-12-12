-- ================================================
-- StarArc Production Migration 024: Login Backup (Backup Email + TOTP Authenticator)
-- ================================================

SET search_path TO public;

-- 1. Optional verified backup email on auth_users (unique across backup emails, distinct from primary)
ALTER TABLE auth_users
  ADD COLUMN IF NOT EXISTS backup_email_normalized TEXT UNIQUE,
  ADD COLUMN IF NOT EXISTS backup_email_verified_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'auth_users_backup_email_distinct'
  ) THEN
    ALTER TABLE auth_users
      ADD CONSTRAINT auth_users_backup_email_distinct
      CHECK (backup_email_normalized IS NULL OR backup_email_normalized <> email_normalized);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_auth_users_backup_email
  ON auth_users (backup_email_normalized)
  WHERE backup_email_normalized IS NOT NULL;

-- 2. Dedicated OTP verification table for authenticated email changes & backup email linking
--    (isolated from login OTPs in auth_otp_codes to prevent cross-purpose replay)
CREATE TABLE IF NOT EXISTS auth_email_verifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  target_email_normalized TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('change_primary', 'add_backup')),
  code_hash TEXT NOT NULL,
  attempts SMALLINT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  ip_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_auth_email_verif_user_purpose
  ON auth_email_verifications (user_id, purpose, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_auth_email_verif_target
  ON auth_email_verifications (target_email_normalized, created_at DESC);

-- 3. Authenticator App (RFC 6238 TOTP: SHA-1, 6 digits, 30s period)
CREATE TABLE IF NOT EXISTS auth_user_totp (
  user_id UUID PRIMARY KEY REFERENCES auth_users(id) ON DELETE CASCADE,
  secret_encrypted TEXT NOT NULL,
  enabled_at TIMESTAMPTZ,
  last_used_step BIGINT NOT NULL DEFAULT 0,
  failed_attempts SMALLINT NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Short-lived TOTP Account Recovery Sessions (10-minute TTL)
CREATE TABLE IF NOT EXISTS auth_totp_recovery_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  new_email_normalized TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  otp_hash TEXT NOT NULL,
  attempts SMALLINT NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_auth_totp_recovery_user
  ON auth_totp_recovery_sessions (user_id, created_at DESC);
