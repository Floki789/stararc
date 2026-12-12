-- ================================================
-- StarArc Production Migration 023: Persist User Locale on auth_users (M-012)
-- ================================================

SET search_path TO public;

ALTER TABLE auth_users
  ADD COLUMN IF NOT EXISTS locale TEXT NOT NULL DEFAULT 'de';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'auth_users_locale_check'
  ) THEN
    ALTER TABLE auth_users
      ADD CONSTRAINT auth_users_locale_check CHECK (locale IN ('de', 'en'));
  END IF;
END $$;
