import crypto from 'crypto';
import { Pool } from 'pg';
import { pool as defaultPool } from '../database/connection';
import { HeadlessApiError } from './headlessAuthService';
import {
  PlanJwtPayload,
  PlanTier,
  resolveEffectivePlan,
  SubscriptionStatus,
} from './planJwtService';

const MAX_VAULT_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB
export { MAX_VAULT_SIZE_BYTES };
export const MAX_VAULT_HISTORY_VERSIONS = 5;
export const CANCELED_READ_ONLY_RETENTION_DAYS = 90;
const CANCELED_READ_ONLY_RETENTION_MS = CANCELED_READ_ONLY_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type VaultAccessMode = 'read_write' | 'read_only' | 'denied';

export interface VaultHeaderKdf {
  alg?: string;
  name?: string;
  iterations: number;
  salt: string;
}

export interface VaultWrappedDek {
  iv: string;
  ciphertext: string;
}

export interface VaultHeader {
  magic?: string;
  formatVersion: 1 | 2;
  kdf: VaultHeaderKdf;
  cipher?: string;
  wrappedDekByPassword?: VaultWrappedDek;
  wrappedDekByRecovery?: VaultWrappedDek;
  iv: string;
  compression: 'gzip' | 'none';
  deviceId?: string;
}

const ALLOWED_VAULT_HEADER_KEYS = new Set<string>([
  'magic',
  'formatVersion',
  'kdf',
  'cipher',
  'wrappedDekByPassword',
  'wrappedDekByRecovery',
  'iv',
  'compression',
  'deviceId',
]);

const ALLOWED_KDF_KEYS = new Set<string>(['alg', 'name', 'iterations', 'salt']);
const ALLOWED_WRAPPED_DEK_KEYS = new Set<string>(['iv', 'ciphertext']);

export interface VaultRecord {
  userId: string;
  ciphertext: string;
  header: VaultHeader;
  etag: string;
  snapshotVersion: number;
  sizeBytes: number;
  updatedAt: string;
}

export interface VaultMeta {
  exists: boolean;
  etag: string | null;
  snapshotVersion: number | null;
  updatedAt: string | null;
  sizeBytes: number | null;
  accessMode: 'read_write' | 'read_only';
}

export interface VaultHistoryItem {
  id: string;
  etag: string;
  snapshotVersion: number;
  sizeBytes: number;
  createdAt: string;
}

export interface VaultHistoryRecord extends VaultHistoryItem {
  userId: string;
  ciphertext: string;
  header: VaultHeader;
}

export interface VaultSubscriptionRecord {
  plan: PlanTier;
  status: SubscriptionStatus;
  currentPeriodEnd: Date | null;
  updatedAt: Date | null;
}

export interface PutVaultInput {
  ciphertext: string;
  header: VaultHeader;
  snapshotVersion: number;
}

export interface PutVaultPreconditions {
  ifMatch?: string;
  ifNoneMatch?: string;
}

export interface PutVaultResult {
  vault: VaultRecord;
  created: boolean;
}

export class VaultConflictError extends HeadlessApiError {
  public readonly currentVault: VaultRecord | null;

  constructor(currentVault: VaultRecord | null, message = 'Vault ETag conflict') {
    super(409, 'VAULT_CONFLICT', message);
    this.name = 'VaultConflictError';
    this.currentVault = currentVault;
  }
}

export interface VaultRepository {
  userExists(userId: string): Promise<boolean>;
  getSubscription(userId: string): Promise<VaultSubscriptionRecord | null>;
  getVault(userId: string): Promise<VaultRecord | null>;
  putVaultAtomic(
    userId: string,
    input: {
      ciphertext: string;
      header: VaultHeader;
      etag: string;
      snapshotVersion: number;
      sizeBytes: number;
    },
    preconditions: PutVaultPreconditions
  ): Promise<{ ok: true; vault: VaultRecord; created: boolean } | { ok: false; currentVault: VaultRecord | null }>;
  deleteVault(userId: string): Promise<boolean>;
  listHistory(userId: string): Promise<VaultHistoryItem[]>;
  restoreFromHistory(
    userId: string,
    historyId: string,
    newEtag: string
  ): Promise<VaultRecord | null>;
}

function normalizeEtag(raw?: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed === '*') return '*';
  // Strip optional weak prefix and surrounding quotes: W/"abc" -> abc
  return trimmed.replace(/^W\//i, '').replace(/^"(.*)"$/, '$1').trim() || undefined;
}

function generateEtag(ciphertext: string, snapshotVersion: number): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${snapshotVersion}:`)
    .update(ciphertext)
    .update(crypto.randomBytes(8))
    .digest('hex')
    .slice(0, 32);
  return hash;
}

function toIsoString(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

export class PostgresVaultRepository implements VaultRepository {
  private readonly pool: Pool;

  constructor(pool: Pool = defaultPool) {
    this.pool = pool;
  }

  public async userExists(userId: string): Promise<boolean> {
    const res = await this.pool.query(
      `SELECT 1 FROM auth_users WHERE id = $1 LIMIT 1`,
      [userId]
    );
    return res.rows.length > 0;
  }

  public async getSubscription(userId: string): Promise<VaultSubscriptionRecord | null> {
    const res = await this.pool.query(
      `SELECT plan, status, current_period_end, updated_at
       FROM billing_subscriptions
       WHERE user_id = $1`,
      [userId]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      plan: row.plan as PlanTier,
      status: row.status as SubscriptionStatus,
      currentPeriodEnd: row.current_period_end ? new Date(row.current_period_end) : null,
      updatedAt: row.updated_at ? new Date(row.updated_at) : null,
    };
  }

  public async getVault(userId: string): Promise<VaultRecord | null> {
    const res = await this.pool.query(
      `SELECT user_id, ciphertext, header, etag, snapshot_version, size_bytes, updated_at
       FROM vault_blobs
       WHERE user_id = $1`,
      [userId]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      userId: row.user_id,
      ciphertext: row.ciphertext,
      header: row.header,
      etag: row.etag,
      snapshotVersion: Number(row.snapshot_version),
      sizeBytes: Number(row.size_bytes),
      updatedAt: toIsoString(row.updated_at),
    };
  }

  public async putVaultAtomic(
    userId: string,
    input: {
      ciphertext: string;
      header: VaultHeader;
      etag: string;
      snapshotVersion: number;
      sizeBytes: number;
    },
    preconditions: PutVaultPreconditions
  ): Promise<
    | { ok: true; vault: VaultRecord; created: boolean }
    | { ok: false; currentVault: VaultRecord | null }
  > {
    const ifMatch = normalizeEtag(preconditions.ifMatch);
    const ifNoneMatch = normalizeEtag(preconditions.ifNoneMatch);

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const existingRes = await client.query(
        `SELECT user_id, ciphertext, header, etag, snapshot_version, size_bytes, updated_at
         FROM vault_blobs
         WHERE user_id = $1
         FOR UPDATE`,
        [userId]
      );
      const existingRow = existingRes.rows[0];
      const existing: VaultRecord | null = existingRow
        ? {
            userId: existingRow.user_id,
            ciphertext: existingRow.ciphertext,
            header: existingRow.header,
            etag: existingRow.etag,
            snapshotVersion: Number(existingRow.snapshot_version),
            sizeBytes: Number(existingRow.size_bytes),
            updatedAt: toIsoString(existingRow.updated_at),
          }
        : null;

      if (!existing) {
        // First upload: reject if caller asserted a specific existing ETag
        if (ifMatch && ifMatch !== '*') {
          await client.query('ROLLBACK');
          return { ok: false, currentVault: null };
        }

        const insertRes = await client.query(
          `INSERT INTO vault_blobs (user_id, ciphertext, header, etag, snapshot_version, size_bytes, updated_at)
           VALUES ($1, $2, $3::jsonb, $4, $5, $6, NOW())
           ON CONFLICT (user_id) DO NOTHING
           RETURNING user_id, ciphertext, header, etag, snapshot_version, size_bytes, updated_at`,
          [
            userId,
            input.ciphertext,
            JSON.stringify(input.header),
            input.etag,
            input.snapshotVersion,
            input.sizeBytes,
          ]
        );

        if (insertRes.rowCount === 0) {
          await client.query('ROLLBACK');
          const latest = await this.getVault(userId);
          return { ok: false, currentVault: latest };
        }

        await client.query('COMMIT');
        const createdRow = insertRes.rows[0];
        return {
          ok: true,
          created: true,
          vault: {
            userId: createdRow.user_id,
            ciphertext: createdRow.ciphertext,
            header: createdRow.header,
            etag: createdRow.etag,
            snapshotVersion: Number(createdRow.snapshot_version),
            sizeBytes: Number(createdRow.size_bytes),
            updatedAt: toIsoString(createdRow.updated_at),
          },
        };
      }

      // Vault already exists
      if (ifNoneMatch === '*') {
        await client.query('ROLLBACK');
        return { ok: false, currentVault: existing };
      }

      if (!ifMatch || (ifMatch !== '*' && ifMatch !== existing.etag)) {
        await client.query('ROLLBACK');
        return { ok: false, currentVault: existing };
      }

      // Archive previous version in vault_blob_history
      await client.query(
        `INSERT INTO vault_blob_history (user_id, ciphertext, header, etag, snapshot_version, size_bytes, created_at)
         VALUES ($1, $2, $3::jsonb, $4, $5, $6, NOW())`,
        [
          userId,
          existing.ciphertext,
          JSON.stringify(existing.header),
          existing.etag,
          existing.snapshotVersion,
          existing.sizeBytes,
        ]
      );

      // Atomic conditional update guarded by expected etag
      const updateRes = await client.query(
        `UPDATE vault_blobs
         SET ciphertext = $2,
             header = $3::jsonb,
             etag = $4,
             snapshot_version = $5,
             size_bytes = $6,
             updated_at = NOW()
         WHERE user_id = $1 AND etag = $7
         RETURNING user_id, ciphertext, header, etag, snapshot_version, size_bytes, updated_at`,
        [
          userId,
          input.ciphertext,
          JSON.stringify(input.header),
          input.etag,
          input.snapshotVersion,
          input.sizeBytes,
          existing.etag,
        ]
      );

      if (updateRes.rowCount === 0) {
        await client.query('ROLLBACK');
        const latest = await this.getVault(userId);
        return { ok: false, currentVault: latest };
      }

      // Prune history to keep only the last MAX_VAULT_HISTORY_VERSIONS
      await client.query(
        `DELETE FROM vault_blob_history
         WHERE user_id = $1
           AND id NOT IN (
             SELECT id FROM vault_blob_history
             WHERE user_id = $1
             ORDER BY created_at DESC, id DESC
             LIMIT $2
           )`,
        [userId, MAX_VAULT_HISTORY_VERSIONS]
      );

      await client.query('COMMIT');
      const updatedRow = updateRes.rows[0];
      return {
        ok: true,
        created: false,
        vault: {
          userId: updatedRow.user_id,
          ciphertext: updatedRow.ciphertext,
          header: updatedRow.header,
          etag: updatedRow.etag,
          snapshotVersion: Number(updatedRow.snapshot_version),
          sizeBytes: Number(updatedRow.size_bytes),
          updatedAt: toIsoString(updatedRow.updated_at),
        },
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  public async deleteVault(userId: string): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`DELETE FROM vault_blob_history WHERE user_id = $1`, [userId]);
      const delRes = await client.query(`DELETE FROM vault_blobs WHERE user_id = $1`, [userId]);
      await client.query('COMMIT');
      return (delRes.rowCount ?? 0) > 0;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  public async listHistory(userId: string): Promise<VaultHistoryItem[]> {
    const res = await this.pool.query(
      `SELECT id, etag, snapshot_version, size_bytes, created_at
       FROM vault_blob_history
       WHERE user_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2`,
      [userId, MAX_VAULT_HISTORY_VERSIONS]
    );
    return res.rows.map((row) => ({
      id: row.id,
      etag: row.etag,
      snapshotVersion: Number(row.snapshot_version),
      sizeBytes: Number(row.size_bytes),
      createdAt: toIsoString(row.created_at),
    }));
  }

  public async restoreFromHistory(
    userId: string,
    historyId: string,
    newEtag: string
  ): Promise<VaultRecord | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const histRes = await client.query(
        `SELECT id, user_id, ciphertext, header, etag, snapshot_version, size_bytes, created_at
         FROM vault_blob_history
         WHERE id = $1 AND user_id = $2`,
        [historyId, userId]
      );
      const histRow = histRes.rows[0];
      if (!histRow) {
        await client.query('ROLLBACK');
        return null;
      }

      const currentRes = await client.query(
        `SELECT user_id, ciphertext, header, etag, snapshot_version, size_bytes, updated_at
         FROM vault_blobs
         WHERE user_id = $1
         FOR UPDATE`,
        [userId]
      );
      const currentRow = currentRes.rows[0];
      const nextVersion = Math.max(
        Number(currentRow?.snapshot_version ?? 0),
        Number(histRow.snapshot_version ?? 0)
      ) + 1;

      if (currentRow) {
        await client.query(
          `INSERT INTO vault_blob_history (user_id, ciphertext, header, etag, snapshot_version, size_bytes, created_at)
           VALUES ($1, $2, $3::jsonb, $4, $5, $6, NOW())`,
          [
            userId,
            currentRow.ciphertext,
            JSON.stringify(currentRow.header),
            currentRow.etag,
            Number(currentRow.snapshot_version),
            Number(currentRow.size_bytes),
          ]
        );
      }

      const upsertRes = await client.query(
        `INSERT INTO vault_blobs (user_id, ciphertext, header, etag, snapshot_version, size_bytes, updated_at)
         VALUES ($1, $2, $3::jsonb, $4, $5, $6, NOW())
         ON CONFLICT (user_id) DO UPDATE
           SET ciphertext = EXCLUDED.ciphertext,
               header = EXCLUDED.header,
               etag = EXCLUDED.etag,
               snapshot_version = EXCLUDED.snapshot_version,
               size_bytes = EXCLUDED.size_bytes,
               updated_at = NOW()
         RETURNING user_id, ciphertext, header, etag, snapshot_version, size_bytes, updated_at`,
        [
          userId,
          histRow.ciphertext,
          JSON.stringify(histRow.header),
          newEtag,
          nextVersion,
          Number(histRow.size_bytes),
        ]
      );

      await client.query(
        `DELETE FROM vault_blob_history
         WHERE user_id = $1
           AND id NOT IN (
             SELECT id FROM vault_blob_history
             WHERE user_id = $1
             ORDER BY created_at DESC, id DESC
             LIMIT $2
           )`,
        [userId, MAX_VAULT_HISTORY_VERSIONS]
      );

      await client.query('COMMIT');
      const restored = upsertRes.rows[0];
      return {
        userId: restored.user_id,
        ciphertext: restored.ciphertext,
        header: restored.header,
        etag: restored.etag,
        snapshotVersion: Number(restored.snapshot_version),
        sizeBytes: Number(restored.size_bytes),
        updatedAt: toIsoString(restored.updated_at),
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}

export class VaultService {
  private readonly repo: VaultRepository;
  private readonly nowProvider: () => number;

  constructor(options?: { repository?: VaultRepository; nowProvider?: () => number }) {
    this.repo = options?.repository ?? new PostgresVaultRepository();
    this.nowProvider = options?.nowProvider ?? (() => Date.now());
  }

  public async resolveAccessMode(planAuth: PlanJwtPayload): Promise<VaultAccessMode> {
    const nowMs = this.nowProvider();
    const nowSeconds = Math.floor(nowMs / 1000);

    // Fail closed if the auth_users row has been deleted (e.g. after DELETE /v1/auth/account)
    const exists = await this.repo.userExists(planAuth.sub);
    if (!exists) {
      throw new HeadlessApiError(
        401,
        'ACCOUNT_NOT_FOUND',
        'User account no longer exists.'
      );
    }

    const dbSub = await this.repo.getSubscription(planAuth.sub);

    if (dbSub) {
      const effectivePlan = resolveEffectivePlan(
        {
          plan: dbSub.plan,
          status: dbSub.status,
          currentPeriodEnd: dbSub.currentPeriodEnd,
        },
        nowSeconds
      );

      if (effectivePlan === 'nova' || effectivePlan === 'galaxy') {
        return 'read_write';
      }

      if (dbSub.status === 'canceled') {
        const refDate = dbSub.currentPeriodEnd ?? dbSub.updatedAt;
        if (refDate && nowMs - refDate.getTime() <= CANCELED_READ_ONLY_RETENTION_MS) {
          return 'read_only';
        }
        return 'denied';
      }

      // Past-due beyond payment retry grace: treat as read-only for 90 days so user can export
      if (dbSub.status === 'past_due') {
        const refDate = dbSub.currentPeriodEnd ?? dbSub.updatedAt;
        if (refDate && nowMs - refDate.getTime() <= CANCELED_READ_ONLY_RETENTION_MS) {
          return 'read_only';
        }
      }

      return 'denied';
    }

    // Fallback to verified JWT claims when no billing_subscriptions row is present yet
    // Align past_due check with resolveEffectivePlan()'s 7-day PAST_DUE_GRACE_SECONDS window
    const effectiveJwtPlan = resolveEffectivePlan(
      {
        plan: planAuth.plan,
        status: planAuth.status,
        currentPeriodEnd: planAuth.currentPeriodEnd,
      },
      nowSeconds
    );

    if (effectiveJwtPlan === 'nova' || effectiveJwtPlan === 'galaxy') {
      return 'read_write';
    }

    if (planAuth.status === 'canceled' || planAuth.status === 'past_due') {
      const refMs =
        typeof planAuth.currentPeriodEnd === 'number'
          ? planAuth.currentPeriodEnd * 1000
          : planAuth.iat * 1000;
      if (nowMs - refMs <= CANCELED_READ_ONLY_RETENTION_MS) {
        return 'read_only';
      }
      return 'denied';
    }

    return 'denied';
  }

  private assertCanRead(mode: VaultAccessMode): asserts mode is 'read_write' | 'read_only' {
    if (mode === 'denied') {
      throw new HeadlessApiError(
        403,
        'VAULT_PLAN_REQUIRED',
        'StarArc Cloud Vault requires an active Nova or Galaxy plan.'
      );
    }
  }

  private assertCanWrite(mode: VaultAccessMode): void {
    if (mode === 'read_only') {
      throw new HeadlessApiError(
        403,
        'VAULT_READ_ONLY',
        'Your subscription has ended. Your vault is read-only for 90 days for export.'
      );
    }
    if (mode === 'denied') {
      throw new HeadlessApiError(
        403,
        'VAULT_PLAN_REQUIRED',
        'StarArc Cloud Vault requires an active Nova or Galaxy plan.'
      );
    }
  }

  private validatePutPayload(input: PutVaultInput): { sizeBytes: number } {
    if (!input || typeof input !== 'object') {
      throw new HeadlessApiError(400, 'INVALID_VAULT_PAYLOAD', 'Vault payload is required.');
    }

    if (typeof input.ciphertext !== 'string' || input.ciphertext.trim().length === 0) {
      throw new HeadlessApiError(400, 'INVALID_VAULT_PAYLOAD', 'ciphertext must be a non-empty string.');
    }

    if (!input.header || typeof input.header !== 'object' || Array.isArray(input.header)) {
      throw new HeadlessApiError(400, 'INVALID_VAULT_HEADER', 'header must be a valid JSON object.');
    }

    const headerRecord = input.header as unknown as Record<string, unknown>;
    for (const key of Object.keys(headerRecord)) {
      if (!ALLOWED_VAULT_HEADER_KEYS.has(key)) {
        throw new HeadlessApiError(
          400,
          'INVALID_VAULT_HEADER',
          `Unknown header property "${key}" is not allowed.`
        );
      }
    }

    if (
      input.header.magic !== undefined &&
      (typeof input.header.magic !== 'string' || !input.header.magic.trim())
    ) {
      throw new HeadlessApiError(400, 'INVALID_VAULT_HEADER', 'header.magic must be a non-empty string.');
    }

    if (
      input.header.cipher !== undefined &&
      (typeof input.header.cipher !== 'string' || !input.header.cipher.trim())
    ) {
      throw new HeadlessApiError(400, 'INVALID_VAULT_HEADER', 'header.cipher must be a non-empty string.');
    }

    if (
      input.header.deviceId !== undefined &&
      (typeof input.header.deviceId !== 'string' || !input.header.deviceId.trim())
    ) {
      throw new HeadlessApiError(400, 'INVALID_VAULT_HEADER', 'header.deviceId must be a non-empty string.');
    }

    const fmt = input.header.formatVersion;
    if (fmt !== 1 && fmt !== 2) {
      throw new HeadlessApiError(400, 'UNSUPPORTED_FORMAT_VERSION', 'header.formatVersion must be 1 or 2.');
    }

    if (!input.header.kdf || typeof input.header.kdf !== 'object' || Array.isArray(input.header.kdf)) {
      throw new HeadlessApiError(400, 'INVALID_VAULT_HEADER', 'header.kdf must be a valid object.');
    }

    const kdfRecord = input.header.kdf as unknown as Record<string, unknown>;
    for (const key of Object.keys(kdfRecord)) {
      if (!ALLOWED_KDF_KEYS.has(key)) {
        throw new HeadlessApiError(
          400,
          'INVALID_VAULT_HEADER',
          `Unknown header.kdf property "${key}" is not allowed.`
        );
      }
    }
    if (
      typeof kdfRecord.iterations !== 'number' ||
      !Number.isInteger(kdfRecord.iterations) ||
      kdfRecord.iterations < 1 ||
      typeof kdfRecord.salt !== 'string' ||
      !kdfRecord.salt
    ) {
      throw new HeadlessApiError(
        400,
        'INVALID_VAULT_HEADER',
        'header.kdf must contain positive integer iterations and non-empty salt.'
      );
    }
    if (kdfRecord.alg !== undefined && typeof kdfRecord.alg !== 'string') {
      throw new HeadlessApiError(400, 'INVALID_VAULT_HEADER', 'header.kdf.alg must be a string.');
    }
    if (kdfRecord.name !== undefined && typeof kdfRecord.name !== 'string') {
      throw new HeadlessApiError(400, 'INVALID_VAULT_HEADER', 'header.kdf.name must be a string.');
    }

    const validateWrappedDek = (fieldName: string, raw: unknown): void => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new HeadlessApiError(
          400,
          'INVALID_VAULT_HEADER',
          `header.${fieldName} must be an object with iv and ciphertext.`
        );
      }
      const wrapped = raw as Record<string, unknown>;
      for (const key of Object.keys(wrapped)) {
        if (!ALLOWED_WRAPPED_DEK_KEYS.has(key)) {
          throw new HeadlessApiError(
            400,
            'INVALID_VAULT_HEADER',
            `Unknown header.${fieldName} property "${key}" is not allowed.`
          );
        }
      }
      if (
        typeof wrapped.iv !== 'string' ||
        !wrapped.iv ||
        typeof wrapped.ciphertext !== 'string' ||
        !wrapped.ciphertext
      ) {
        throw new HeadlessApiError(
          400,
          'INVALID_VAULT_HEADER',
          `header.${fieldName} with iv and ciphertext is required.`
        );
      }
    };

    if (fmt === 2) {
      validateWrappedDek('wrappedDekByPassword', input.header.wrappedDekByPassword);
    } else if (input.header.wrappedDekByPassword !== undefined) {
      validateWrappedDek('wrappedDekByPassword', input.header.wrappedDekByPassword);
    }

    if (input.header.wrappedDekByRecovery !== undefined) {
      validateWrappedDek('wrappedDekByRecovery', input.header.wrappedDekByRecovery);
    }

    if (typeof input.header.iv !== 'string' || !input.header.iv) {
      throw new HeadlessApiError(400, 'INVALID_VAULT_HEADER', 'header.iv is required.');
    }

    if (input.header.compression !== 'gzip' && input.header.compression !== 'none') {
      throw new HeadlessApiError(
        400,
        'INVALID_VAULT_HEADER',
        'header.compression must be "gzip" or "none".'
      );
    }

    if (
      typeof input.snapshotVersion !== 'number' ||
      !Number.isInteger(input.snapshotVersion) ||
      input.snapshotVersion < 1
    ) {
      throw new HeadlessApiError(
        400,
        'INVALID_SNAPSHOT_VERSION',
        'snapshotVersion must be a positive integer.'
      );
    }

    const headerBytes = Buffer.byteLength(JSON.stringify(input.header), 'utf8');
    const cipherBytes = Buffer.byteLength(input.ciphertext, 'utf8');
    const sizeBytes = headerBytes + cipherBytes;

    if (sizeBytes > MAX_VAULT_SIZE_BYTES) {
      throw new HeadlessApiError(
        413,
        'VAULT_TOO_LARGE',
        'Encrypted vault exceeds the 10 MB size limit.'
      );
    }

    return { sizeBytes };
  }

  public async getMeta(planAuth: PlanJwtPayload): Promise<VaultMeta> {
    const mode = await this.resolveAccessMode(planAuth);
    this.assertCanRead(mode);

    const vault = await this.repo.getVault(planAuth.sub);
    if (!vault) {
      return {
        exists: false,
        etag: null,
        snapshotVersion: null,
        updatedAt: null,
        sizeBytes: null,
        accessMode: mode,
      };
    }

    return {
      exists: true,
      etag: vault.etag,
      snapshotVersion: vault.snapshotVersion,
      updatedAt: vault.updatedAt,
      sizeBytes: vault.sizeBytes,
      accessMode: mode,
    };
  }

  public async getVault(
    planAuth: PlanJwtPayload
  ): Promise<{ vault: Omit<VaultRecord, 'userId'> | null; accessMode: 'read_write' | 'read_only' }> {
    const mode = await this.resolveAccessMode(planAuth);
    this.assertCanRead(mode);

    const vault = await this.repo.getVault(planAuth.sub);
    if (!vault) {
      return { vault: null, accessMode: mode };
    }

    const { userId: _uid, ...publicVault } = vault;
    return { vault: publicVault, accessMode: mode };
  }

  public async putVault(
    planAuth: PlanJwtPayload,
    input: PutVaultInput,
    preconditions: PutVaultPreconditions
  ): Promise<PutVaultResult> {
    const mode = await this.resolveAccessMode(planAuth);
    this.assertCanWrite(mode);

    const { sizeBytes } = this.validatePutPayload(input);
    const etag = generateEtag(input.ciphertext, input.snapshotVersion);

    const res = await this.repo.putVaultAtomic(
      planAuth.sub,
      {
        ciphertext: input.ciphertext,
        header: input.header,
        etag,
        snapshotVersion: input.snapshotVersion,
        sizeBytes,
      },
      preconditions
    );

    if (!res.ok) {
      throw new VaultConflictError(
        res.currentVault,
        'Vault was modified concurrently. Please pull, merge, and retry.'
      );
    }

    return {
      vault: res.vault,
      created: res.created,
    };
  }

  public async deleteVault(planAuth: PlanJwtPayload): Promise<{ deleted: boolean }> {
    const mode = await this.resolveAccessMode(planAuth);
    // Allow users in read_write OR read_only (canceled retention) to delete their own encrypted vault
    this.assertCanRead(mode);
    const deleted = await this.repo.deleteVault(planAuth.sub);
    return { deleted };
  }

  public async listHistory(planAuth: PlanJwtPayload): Promise<VaultHistoryItem[]> {
    const mode = await this.resolveAccessMode(planAuth);
    this.assertCanRead(mode);
    return this.repo.listHistory(planAuth.sub);
  }

  public async restoreHistoryVersion(
    planAuth: PlanJwtPayload,
    historyId: string
  ): Promise<Omit<VaultRecord, 'userId'>> {
    const mode = await this.resolveAccessMode(planAuth);
    this.assertCanWrite(mode);

    if (!historyId || typeof historyId !== 'string' || !UUID_RE.test(historyId)) {
      throw new HeadlessApiError(400, 'INVALID_HISTORY_ID', 'Valid UUID history ID is required.');
    }

    const newEtag = generateEtag(`restore:${historyId}:${Date.now()}`, Date.now());
    const restored = await this.repo.restoreFromHistory(planAuth.sub, historyId, newEtag);
    if (!restored) {
      throw new HeadlessApiError(404, 'HISTORY_NOT_FOUND', 'Vault history version not found.');
    }

    const { userId: _uid, ...publicVault } = restored;
    return publicVault;
  }
}

let defaultVaultService: VaultService | null = null;

export function getVaultService(): VaultService {
  if (!defaultVaultService) {
    defaultVaultService = new VaultService();
  }
  return defaultVaultService;
}
