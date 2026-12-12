#!/usr/bin/env node

/**
 * Consolidated StarArc Headless Migration Runner (M-019)
 *
 * Tracks applied SQL migrations in `schema_migrations` with SHA-256 checksum
 * verification and executes the ordered headless migration manifest inside
 * transactions (`BEGIN ... COMMIT`, `ROLLBACK` on failure).
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const HEADLESS_MIGRATION_MANIFEST = [
  '021_headless_auth_billing.sql',
  '022_vault_blobs.sql',
  '023_auth_user_locale.sql',
  '024_login_backup_and_totp.sql',
];

const DEFAULT_MIGRATIONS_DIR = path.join(__dirname, 'production_changes');

function computeSha256(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

async function runStarArcMigrations(options = {}) {
  const {
    pool: providedPool,
    migrationsDir = DEFAULT_MIGRATIONS_DIR,
    manifest = HEADLESS_MIGRATION_MANIFEST,
    logger = console,
  } = options;

  let ownPool = null;
  let pool = providedPool;

  if (!pool) {
    require('dotenv').config({ path: path.resolve(__dirname, '..', '..', '.env') });
    const connectionString =
      process.env.DATABASE_URL ||
      (process.env.NODE_ENV !== 'production'
        ? 'postgresql://localhost:5432/stararc'
        : '');

    if (!connectionString) {
      throw new Error('DATABASE_URL environment variable is required in production');
    }

    let ssl = false;
    if (process.env.NODE_ENV === 'production') {
      let ca;
      const rawCa = (process.env.DATABASE_SSL_CA || '').trim();
      const rootCert = (process.env.PGSSLROOTCERT || '').trim();
      if (rawCa) {
        ca = rawCa.includes('-----BEGIN')
          ? rawCa.replace(/\\n/g, '\n')
          : fs.existsSync(rawCa)
          ? fs.readFileSync(rawCa, 'utf8')
          : rawCa.replace(/\\n/g, '\n');
      } else if (rootCert && fs.existsSync(rootCert)) {
        ca = fs.readFileSync(rootCert, 'utf8');
      }
      ssl = { rejectUnauthorized: true, ...(ca ? { ca } : {}) };
    }

    pool = new Pool({
      connectionString,
      ssl,
    });
    ownPool = pool;
  }

  const client =
    typeof pool.connect === 'function' ? await pool.connect() : pool;

  const applied = [];
  const skipped = [];

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id SERIAL PRIMARY KEY,
        filename TEXT NOT NULL UNIQUE,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    for (const filename of manifest) {
      const filePath = path.join(migrationsDir, filename);
      if (!fs.existsSync(filePath)) {
        throw new Error(`Migration file not found: ${filePath}`);
      }

      const sql = fs.readFileSync(filePath, 'utf8');
      const checksum = computeSha256(sql);

      const existing = await client.query(
        'SELECT checksum FROM schema_migrations WHERE filename = $1',
        [filename]
      );

      if (existing.rows && existing.rows.length > 0) {
        const recordedChecksum = existing.rows[0].checksum;
        if (recordedChecksum === checksum) {
          logger.log(`⏭️  Skipping already-applied migration: ${filename}`);
          skipped.push(filename);
          continue;
        }
        throw new Error(
          `Migration checksum mismatch for ${filename}: recorded=${recordedChecksum}, current=${checksum}`
        );
      }

      logger.log(`⚡ Applying migration: ${filename}`);
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)',
          [filename, checksum]
        );
        await client.query('COMMIT');
        applied.push(filename);
        logger.log(`✅ Applied migration: ${filename}`);
      } catch (migrationError) {
        await client.query('ROLLBACK').catch(() => {});
        throw migrationError;
      }
    }

    return { applied, skipped };
  } finally {
    if (client !== pool && typeof client.release === 'function') {
      client.release();
    }
    if (ownPool && typeof ownPool.end === 'function') {
      await ownPool.end();
    }
  }
}

if (require.main === module) {
  runStarArcMigrations()
    .then(({ applied, skipped }) => {
      console.log(
        `🎉 StarArc migrations finished (applied: ${applied.length}, skipped: ${skipped.length})`
      );
      process.exit(0);
    })
    .catch((error) => {
      console.error('❌ StarArc migration process failed:', error.message);
      process.exit(1);
    });
}

module.exports = {
  HEADLESS_MIGRATION_MANIFEST,
  computeSha256,
  runStarArcMigrations,
};
