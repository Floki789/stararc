-- ================================================
-- StarArc Production Migration 004: Zero-Knowledge Cloud Vault Blobs & History
-- Hosting Region: CH/EU (nDSG / DSGVO compliant)
-- ================================================

SET search_path TO public;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Current encrypted vault snapshot per user (Zero-Knowledge: ciphertext + non-secret header only)
CREATE TABLE IF NOT EXISTS vault_blobs (
  user_id UUID PRIMARY KEY REFERENCES auth_users(id) ON DELETE CASCADE,
  ciphertext TEXT NOT NULL,
  header JSONB NOT NULL,
  etag TEXT NOT NULL,
  snapshot_version INT NOT NULL DEFAULT 1,
  size_bytes INT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deletion_warning_sent_at TIMESTAMPTZ
);

ALTER TABLE vault_blobs
  ADD COLUMN IF NOT EXISTS deletion_warning_sent_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_vault_blobs_deletion_warning
  ON vault_blobs (deletion_warning_sent_at)
  WHERE deletion_warning_sent_at IS NULL;

-- 2. Rolling history of the last 5 encrypted vault versions per user
CREATE TABLE IF NOT EXISTS vault_blob_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  ciphertext TEXT NOT NULL,
  header JSONB NOT NULL,
  etag TEXT NOT NULL,
  snapshot_version INT NOT NULL,
  size_bytes INT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_vault_blob_history_user_created
  ON vault_blob_history (user_id, created_at DESC);
