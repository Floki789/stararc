import fs from 'fs';
import { Pool, PoolConfig } from 'pg';
import dotenv from 'dotenv';

dotenv.config();

function resolvePostgresSslCa(env: NodeJS.ProcessEnv): string | undefined {
  const inlineOrPathCa = env.DATABASE_SSL_CA?.trim();
  if (inlineOrPathCa) {
    if (inlineOrPathCa.includes('-----BEGIN')) {
      return inlineOrPathCa.replace(/\\n/g, '\n');
    }
    if (fs.existsSync(inlineOrPathCa)) {
      return fs.readFileSync(inlineOrPathCa, 'utf8');
    }
    return inlineOrPathCa.replace(/\\n/g, '\n');
  }

  const rootCertPath = env.PGSSLROOTCERT?.trim();
  if (rootCertPath && fs.existsSync(rootCertPath)) {
    return fs.readFileSync(rootCertPath, 'utf8');
  }

  return undefined;
}

export function buildPoolConfig(env: NodeJS.ProcessEnv = process.env): PoolConfig {
  const isProduction = env.NODE_ENV === 'production';
  const connectionString = env.DATABASE_URL?.trim();

  if (isProduction && !connectionString) {
    throw new Error('DATABASE_URL environment variable is required in production');
  }

  let ssl: PoolConfig['ssl'];
  if (isProduction) {
    const ca = resolvePostgresSslCa(env);
    ssl = {
      rejectUnauthorized: true,
      ...(ca ? { ca } : {}),
    };
  }

  return {
    ...(connectionString ? { connectionString } : {}),
    ...(ssl ? { ssl } : {}),
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  };
}

export const pool = new Pool(buildPoolConfig());

// Test connection
pool.on('connect', () => {
  console.log('✅ Connected to PostgreSQL database');
});

pool.on('error', (err) => {
  console.error('❌ PostgreSQL connection error:', err);
  process.exit(-1);
});

// Graceful shutdown
process.on('SIGINT', async () => {
  console.log('Closing database connection...');
  await pool.end();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  console.log('Closing database connection...');
  await pool.end();
  process.exit(0);
});