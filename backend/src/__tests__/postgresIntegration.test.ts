import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Pool, PoolClient } from 'pg';
import {
  PostgresVaultRetentionRepository,
  VAULT_RETENTION_ADVISORY_LOCK_KEY,
} from '../services/vaultRetentionService';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  HEADLESS_MIGRATION_MANIFEST,
  computeSha256,
  runStarArcMigrations,
} = require('../../database/migrations/run-migrations') as {
  HEADLESS_MIGRATION_MANIFEST: string[];
  computeSha256: (content: string) => string;
  runStarArcMigrations: (options: {
    pool: { connect: () => Promise<PoolClient> };
    migrationsDir?: string;
    manifest?: string[];
    logger?: { log: (...args: unknown[]) => void };
  }) => Promise<{ applied: string[]; skipped: string[] }>;
};

const PROD_MIGRATIONS_DIR = path.resolve(
  __dirname,
  '../../database/migrations/production_changes'
);
const TEST_SCHEMA_PATTERN = /^test_pg_[a-f0-9]{12}$/;

function rewriteMigrationSearchPath(sql: string, targetSchema: string): string {
  if (!TEST_SCHEMA_PATTERN.test(targetSchema)) {
    throw new Error(`Invalid temporary test schema name: ${targetSchema}`);
  }
  return sql.replace(
    /SET\s+search_path\s+TO\s+public\s*;/gi,
    `SET search_path TO ${targetSchema};`
  );
}

function prepareIsolatedMigrationsDir(targetSchema: string): string {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stararc-pg-migrations-'));
  for (const filename of HEADLESS_MIGRATION_MANIFEST) {
    const sourcePath = path.join(PROD_MIGRATIONS_DIR, filename);
    const originalSql = fs.readFileSync(sourcePath, 'utf8');
    const isolatedSql = rewriteMigrationSearchPath(originalSql, targetSchema);
    fs.writeFileSync(path.join(tempDir, filename), isolatedSql, 'utf8');
  }
  return tempDir;
}

function formatConnectionError(err: unknown): string {
  if (err && typeof err === 'object') {
    const anyErr = err as {
      message?: string;
      code?: string;
      errors?: Array<{ message?: string; code?: string }>;
    };
    if (anyErr.message && anyErr.message.trim().length > 0) {
      return anyErr.code ? `${anyErr.code}: ${anyErr.message}` : anyErr.message;
    }
    if (Array.isArray(anyErr.errors) && anyErr.errors.length > 0) {
      const details = anyErr.errors
        .map((e) => e.code || e.message)
        .filter(Boolean)
        .join(', ');
      if (details) {
        return details;
      }
    }
    if (anyErr.code) {
      return anyErr.code;
    }
  }
  return String(err);
}

function sanitizeConnectionTarget(connectionString: string): string {
  try {
    const parsed = new URL(connectionString);
    const host = parsed.hostname || 'localhost';
    const port = parsed.port || '5432';
    const db = parsed.pathname || '/stararc';
    return `${parsed.protocol}//${host}:${port}${db}`;
  } catch {
    return '<configured DATABASE_URL>';
  }
}

interface SchemaScopedPool {
  connect: () => Promise<PoolClient>;
  query: <T extends Record<string, any> = Record<string, any>>(
    sql: string,
    params?: unknown[]
  ) => Promise<{ rows: T[]; rowCount: number | null }>;
}

function createSchemaScopedPool(basePool: Pool, schemaName: string): SchemaScopedPool {
  if (!TEST_SCHEMA_PATTERN.test(schemaName)) {
    throw new Error(`Invalid temporary test schema name: ${schemaName}`);
  }

  return {
    connect: async (): Promise<PoolClient> => {
      const client = await basePool.connect();
      try {
        await client.query(`SET search_path TO "${schemaName}"`);
        return client;
      } catch (err) {
        client.release();
        throw err;
      }
    },
    query: async <T extends Record<string, any> = Record<string, any>>(
      sql: string,
      params?: unknown[]
    ): Promise<{ rows: T[]; rowCount: number | null }> => {
      const client = await basePool.connect();
      try {
        await client.query(`SET search_path TO "${schemaName}"`);
        const result = await client.query<T>(sql, params);
        return { rows: result.rows, rowCount: result.rowCount };
      } finally {
        client.release();
      }
    },
  };
}

describe('PostgreSQL migration isolation helpers (M-023)', () => {
  it('rewrites SET search_path TO public in all manifest SQL files to an isolated test schema', () => {
    const sampleSchema = 'test_pg_0123456789ab';
    expect(HEADLESS_MIGRATION_MANIFEST).toEqual([
      '021_headless_auth_billing.sql',
      '022_vault_blobs.sql',
      '023_auth_user_locale.sql',
      '024_login_backup_and_totp.sql',
    ]);

    for (const filename of HEADLESS_MIGRATION_MANIFEST) {
      const sql = fs.readFileSync(path.join(PROD_MIGRATIONS_DIR, filename), 'utf8');
      expect(sql).toMatch(/SET\s+search_path\s+TO\s+public\s*;/i);

      const rewritten = rewriteMigrationSearchPath(sql, sampleSchema);
      expect(rewritten).toContain(`SET search_path TO ${sampleSchema};`);
      expect(rewritten).not.toMatch(/SET\s+search_path\s+TO\s+public\s*;/i);
    }

    expect(() => rewriteMigrationSearchPath('SELECT 1;', 'public')).toThrow(
      /Invalid temporary test schema name/
    );
  });
});

describe('Real PostgreSQL DDL, Cascade & Advisory Lock Integration (M-023)', () => {
  const testSchema = `test_pg_${crypto.randomBytes(6).toString('hex')}`;
  const connectionString =
    process.env.TEST_DATABASE_URL ||
    process.env.DATABASE_URL ||
    'postgresql://localhost:5432/stararc';

  let basePool: Pool | null = null;
  let scopedPool: SchemaScopedPool | null = null;
  let tempMigrationsDir: string | null = null;
  let schemaCreated = false;
  let pgAvailable = false;
  let skipReason = '';

  const silentLogger = { log: jest.fn() };

  beforeAll(async () => {
    const candidatePool = new Pool({
      connectionString,
      max: 4,
      connectionTimeoutMillis: 2000,
      idleTimeoutMillis: 5000,
    });
    candidatePool.on('error', () => undefined);

    let probeClient: PoolClient | null = null;
    try {
      probeClient = await candidatePool.connect();
      await probeClient.query('SELECT 1');
      await probeClient.query(`CREATE SCHEMA "${testSchema}"`);
      schemaCreated = true;
      basePool = candidatePool;
      scopedPool = createSchemaScopedPool(candidatePool, testSchema);
      tempMigrationsDir = prepareIsolatedMigrationsDir(testSchema);
      pgAvailable = true;
    } catch (err: unknown) {
      pgAvailable = false;
      const reason = formatConnectionError(err);
      skipReason = `PostgreSQL unreachable at ${sanitizeConnectionTarget(connectionString)} (${reason})`;
      console.info(`⏭️  Skipping real PostgreSQL integration tests (M-023): ${skipReason}`);
      await candidatePool.end().catch(() => undefined);
    } finally {
      if (probeClient) {
        probeClient.release();
      }
    }
  });

  afterAll(async () => {
    if (basePool) {
      if (schemaCreated) {
        await basePool
          .query(`DROP SCHEMA IF EXISTS "${testSchema}" CASCADE`)
          .catch(() => undefined);
      }
      await basePool.end().catch(() => undefined);
      basePool = null;
    }

    if (tempMigrationsDir && fs.existsSync(tempMigrationsDir)) {
      fs.rmSync(tempMigrationsDir, { recursive: true, force: true });
      tempMigrationsDir = null;
    }
  });

  it('applies 021/022/023 migrations idempotently via schema_migrations checksums in an isolated schema', async () => {
    if (!pgAvailable || !scopedPool || !tempMigrationsDir) {
      return;
    }

    const firstRun = await runStarArcMigrations({
      pool: scopedPool,
      migrationsDir: tempMigrationsDir,
      logger: silentLogger,
    });
    expect(firstRun).toEqual({
      applied: [
        '021_headless_auth_billing.sql',
        '022_vault_blobs.sql',
        '023_auth_user_locale.sql',
        '024_login_backup_and_totp.sql',
      ],
      skipped: [],
    });

    const migrationRows = await scopedPool.query<{ filename: string; checksum: string }>(
      'SELECT filename, checksum FROM schema_migrations ORDER BY filename ASC'
    );
    expect(migrationRows.rows).toHaveLength(4);
    for (const filename of HEADLESS_MIGRATION_MANIFEST) {
      const expectedChecksum = computeSha256(
        fs.readFileSync(path.join(tempMigrationsDir, filename), 'utf8')
      );
      const row = migrationRows.rows.find((r) => r.filename === filename);
      expect(row?.checksum).toBe(expectedChecksum);
    }

    const tablesRes = await scopedPool.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = $1
       ORDER BY table_name ASC`,
      [testSchema]
    );
    const tableNames = tablesRes.rows.map((r) => r.table_name);
    expect(tableNames).toEqual(
      expect.arrayContaining([
        'auth_email_verifications',
        'auth_otp_codes',
        'auth_refresh_tokens',
        'auth_totp_recovery_sessions',
        'auth_user_totp',
        'auth_users',
        'billing_subscriptions',
        'schema_migrations',
        'stripe_webhook_events',
        'vault_blob_history',
        'vault_blobs',
      ])
    );

    const secondRun = await runStarArcMigrations({
      pool: scopedPool,
      migrationsDir: tempMigrationsDir,
      logger: silentLogger,
    });
    expect(secondRun).toEqual({
      applied: [],
      skipped: [
        '021_headless_auth_billing.sql',
        '022_vault_blobs.sql',
        '023_auth_user_locale.sql',
        '024_login_backup_and_totp.sql',
      ],
    });
  });

  it("enforces auth_users.locale CHECK constraint ('de' and 'en' allowed, 'fr' rejected by Postgres)", async () => {
    if (!pgAvailable || !scopedPool) {
      return;
    }

    const deRes = await scopedPool.query<{ id: string; locale: string }>(
      `INSERT INTO auth_users (email_normalized, locale)
       VALUES ($1, 'de')
       RETURNING id, locale`,
      ['locale-de@example.com']
    );
    expect(deRes.rows[0]?.locale).toBe('de');

    const enRes = await scopedPool.query<{ id: string; locale: string }>(
      `INSERT INTO auth_users (email_normalized, locale)
       VALUES ($1, 'en')
       RETURNING id, locale`,
      ['locale-en@example.com']
    );
    expect(enRes.rows[0]?.locale).toBe('en');

    const defaultRes = await scopedPool.query<{ id: string; locale: string }>(
      `INSERT INTO auth_users (email_normalized)
       VALUES ($1)
       RETURNING id, locale`,
      ['locale-default@example.com']
    );
    expect(defaultRes.rows[0]?.locale).toBe('de');

    let insertError: (Error & { code?: string; constraint?: string }) | null = null;
    try {
      await scopedPool.query(
        `INSERT INTO auth_users (email_normalized, locale)
         VALUES ($1, 'fr')`,
        ['locale-fr@example.com']
      );
    } catch (err: any) {
      insertError = err;
    }
    expect(insertError).not.toBeNull();
    expect(insertError?.code).toBe('23514');
    expect(insertError?.constraint).toBe('auth_users_locale_check');

    let updateError: (Error & { code?: string; constraint?: string }) | null = null;
    try {
      await scopedPool.query(
        `UPDATE auth_users SET locale = 'fr' WHERE id = $1`,
        [enRes.rows[0]?.id]
      );
    } catch (err: any) {
      updateError = err;
    }
    expect(updateError).not.toBeNull();
    expect(updateError?.code).toBe('23514');
    expect(updateError?.constraint).toBe('auth_users_locale_check');
  });

  it('cascades DELETE on auth_users to vault_blobs and vault_blob_history without affecting other users', async () => {
    if (!pgAvailable || !scopedPool) {
      return;
    }

    const victimRes = await scopedPool.query<{ id: string }>(
      `INSERT INTO auth_users (email_normalized, locale)
       VALUES ($1, 'de')
       RETURNING id`,
      ['cascade-victim@example.com']
    );
    const survivorRes = await scopedPool.query<{ id: string }>(
      `INSERT INTO auth_users (email_normalized, locale)
       VALUES ($1, 'en')
       RETURNING id`,
      ['cascade-survivor@example.com']
    );

    const victimId = victimRes.rows[0]?.id;
    const survivorId = survivorRes.rows[0]?.id;
    expect(victimId).toBeDefined();
    expect(survivorId).toBeDefined();

    await scopedPool.query(
      `INSERT INTO billing_subscriptions (user_id, plan, status)
       VALUES ($1, 'nova', 'active')`,
      [victimId]
    );
    await scopedPool.query(
      `INSERT INTO auth_refresh_tokens (user_id, family_id, token_hash, expires_at)
       VALUES ($1, gen_random_uuid(), $2, NOW() + INTERVAL '30 days')`,
      [victimId, 'victim-refresh-token-hash']
    );

    const sampleHeader = JSON.stringify({ alg: 'AES-256-GCM', v: 1 });
    await scopedPool.query(
      `INSERT INTO vault_blobs (user_id, ciphertext, header, etag, snapshot_version, size_bytes)
       VALUES ($1, $2, $3::jsonb, $4, 2, 128)`,
      [victimId, 'victim-ciphertext-v2', sampleHeader, 'etag-victim-v2']
    );
    await scopedPool.query(
      `INSERT INTO vault_blob_history (user_id, ciphertext, header, etag, snapshot_version, size_bytes)
       VALUES
         ($1, 'victim-ciphertext-v1', $2::jsonb, 'etag-victim-v1', 1, 100),
         ($1, 'victim-ciphertext-v2', $2::jsonb, 'etag-victim-v2', 2, 128)`,
      [victimId, sampleHeader]
    );

    await scopedPool.query(
      `INSERT INTO vault_blobs (user_id, ciphertext, header, etag, snapshot_version, size_bytes)
       VALUES ($1, $2, $3::jsonb, $4, 1, 64)`,
      [survivorId, 'survivor-ciphertext-v1', sampleHeader, 'etag-survivor-v1']
    );
    await scopedPool.query(
      `INSERT INTO vault_blob_history (user_id, ciphertext, header, etag, snapshot_version, size_bytes)
       VALUES ($1, 'survivor-ciphertext-v1', $2::jsonb, 'etag-survivor-v1', 1, 64)`,
      [survivorId, sampleHeader]
    );

    const preVictimBlobs = await scopedPool.query<{ cnt: string }>(
      'SELECT COUNT(*)::text AS cnt FROM vault_blobs WHERE user_id = $1',
      [victimId]
    );
    const preVictimHistory = await scopedPool.query<{ cnt: string }>(
      'SELECT COUNT(*)::text AS cnt FROM vault_blob_history WHERE user_id = $1',
      [victimId]
    );
    expect(Number(preVictimBlobs.rows[0]?.cnt)).toBe(1);
    expect(Number(preVictimHistory.rows[0]?.cnt)).toBe(2);

    // Delete the auth_users row and verify ON DELETE CASCADE across dependent tables
    const deleteRes = await scopedPool.query(
      'DELETE FROM auth_users WHERE id = $1',
      [victimId]
    );
    expect(deleteRes.rowCount).toBe(1);

    const postVictimBlobs = await scopedPool.query<{ cnt: string }>(
      'SELECT COUNT(*)::text AS cnt FROM vault_blobs WHERE user_id = $1',
      [victimId]
    );
    const postVictimHistory = await scopedPool.query<{ cnt: string }>(
      'SELECT COUNT(*)::text AS cnt FROM vault_blob_history WHERE user_id = $1',
      [victimId]
    );
    const postVictimSubs = await scopedPool.query<{ cnt: string }>(
      'SELECT COUNT(*)::text AS cnt FROM billing_subscriptions WHERE user_id = $1',
      [victimId]
    );
    const postVictimTokens = await scopedPool.query<{ cnt: string }>(
      'SELECT COUNT(*)::text AS cnt FROM auth_refresh_tokens WHERE user_id = $1',
      [victimId]
    );
    expect(Number(postVictimBlobs.rows[0]?.cnt)).toBe(0);
    expect(Number(postVictimHistory.rows[0]?.cnt)).toBe(0);
    expect(Number(postVictimSubs.rows[0]?.cnt)).toBe(0);
    expect(Number(postVictimTokens.rows[0]?.cnt)).toBe(0);

    // Survivor rows remain untouched
    const postSurvivorBlobs = await scopedPool.query<{ cnt: string }>(
      'SELECT COUNT(*)::text AS cnt FROM vault_blobs WHERE user_id = $1',
      [survivorId]
    );
    const postSurvivorHistory = await scopedPool.query<{ cnt: string }>(
      'SELECT COUNT(*)::text AS cnt FROM vault_blob_history WHERE user_id = $1',
      [survivorId]
    );
    expect(Number(postSurvivorBlobs.rows[0]?.cnt)).toBe(1);
    expect(Number(postSurvivorHistory.rows[0]?.cnt)).toBe(1);
  });

  it('acquires, enforces cross-session contention on, and releases PostgreSQL advisory locks cleanly', async () => {
    if (!pgAvailable || !basePool) {
      return;
    }

    const testLockKey = 90421000 + crypto.randomInt(1000, 999999);
    const clientA = await basePool.connect();
    const clientB = await basePool.connect();
    let heldByA = false;
    let heldByB = false;

    try {
      const acquireA = await clientA.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock($1) AS locked',
        [testLockKey]
      );
      expect(acquireA.rows[0]?.locked).toBe(true);
      heldByA = true;

      // A second distinct PostgreSQL session cannot acquire the same advisory lock while held
      const contendB = await clientB.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock($1) AS locked',
        [testLockKey]
      );
      expect(contendB.rows[0]?.locked).toBe(false);

      const releaseA = await clientA.query<{ unlocked: boolean }>(
        'SELECT pg_advisory_unlock($1) AS unlocked',
        [testLockKey]
      );
      expect(releaseA.rows[0]?.unlocked).toBe(true);
      heldByA = false;

      // Once released by session A, session B can acquire and release cleanly
      const acquireB = await clientB.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock($1) AS locked',
        [testLockKey]
      );
      expect(acquireB.rows[0]?.locked).toBe(true);
      heldByB = true;

      const releaseB = await clientB.query<{ unlocked: boolean }>(
        'SELECT pg_advisory_unlock($1) AS unlocked',
        [testLockKey]
      );
      expect(releaseB.rows[0]?.unlocked).toBe(true);
      heldByB = false;
    } finally {
      if (heldByA) {
        await clientA.query('SELECT pg_advisory_unlock($1)', [testLockKey]).catch(() => undefined);
      }
      if (heldByB) {
        await clientB.query('SELECT pg_advisory_unlock($1)', [testLockKey]).catch(() => undefined);
      }
      clientA.release();
      clientB.release();
    }

    // Verify PostgresVaultRetentionRepository.withAdvisoryLock against real Postgres
    const repo = new PostgresVaultRetentionRepository(basePool);
    const outcome = await repo.withAdvisoryLock(async () => 'sweep-ran');
    expect(outcome).toEqual({ acquired: true, value: 'sweep-ran' });

    // Confirm VAULT_RETENTION_ADVISORY_LOCK_KEY was cleanly unlocked by withAdvisoryLock
    const verifyClient = await basePool.connect();
    try {
      const reacquire = await verifyClient.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock($1) AS locked',
        [VAULT_RETENTION_ADVISORY_LOCK_KEY]
      );
      expect(reacquire.rows[0]?.locked).toBe(true);
      await verifyClient.query('SELECT pg_advisory_unlock($1)', [
        VAULT_RETENTION_ADVISORY_LOCK_KEY,
      ]);
    } finally {
      verifyClient.release();
    }
  });
});
