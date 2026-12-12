import express from 'express';
import fs from 'fs';
import { IncomingMessage, ServerResponse } from 'http';
import os from 'os';
import path from 'path';
import { Duplex } from 'stream';
import { createApp } from '../app';
import { buildPoolConfig } from '../database/connection';
import { errorHandler } from '../middleware/errorHandler';
import { notFound } from '../middleware/notFound';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  HEADLESS_MIGRATION_MANIFEST,
  computeSha256,
  runStarArcMigrations,
} = require('../../database/migrations/run-migrations');

interface TestResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  json: <T = any>() => T;
}

function injectRequest(
  app: express.Express,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  }
): Promise<TestResponse> {
  return new Promise((resolve, reject) => {
    const bodyBuf = options.body ? Buffer.from(options.body, 'utf8') : Buffer.alloc(0);

    const socket = new Duplex({
      read() {},
      write(_chunk, _enc, cb) {
        cb();
      },
    }) as any;
    socket.remoteAddress = '127.0.0.1';
    socket.encrypted = false;

    const req = new IncomingMessage(socket);
    req.method = options.method;
    req.url = options.path;

    const normalizedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(options.headers ?? {})) {
      normalizedHeaders[k.toLowerCase()] = v;
    }
    if (bodyBuf.length > 0 && !normalizedHeaders['content-length']) {
      normalizedHeaders['content-length'] = String(bodyBuf.length);
    }
    req.headers = normalizedHeaders;

    const res = new ServerResponse(req);
    const chunks: Buffer[] = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);

    res.write = ((chunk: any, ...args: any[]) => {
      if (chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      return origWrite(chunk, ...args);
    }) as any;

    res.end = ((chunk?: any, ...args: any[]) => {
      if (chunk && typeof chunk !== 'function') {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      const rawHeaders = res.getHeaders();
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawHeaders)) {
        if (v !== undefined) {
          headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
        }
      }
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      resolve({
        status: res.statusCode,
        headers,
        body: bodyStr,
        json: <T = any>() => JSON.parse(bodyStr) as T,
      });
      return origEnd(chunk, ...args);
    }) as any;

    res.on('error', reject);
    app(req, res);

    if (bodyBuf.length > 0) {
      req.push(bodyBuf);
    }
    req.complete = true;
    req.push(null);
  });
}

describe('notFound & errorHandler middleware (F-C-007)', () => {
  it('returns real HTTP 404 { error, code: "NOT_FOUND" } for unknown routes (never 500)', async () => {
    const app = createApp();
    const res = await injectRequest(app, {
      method: 'GET',
      path: '/api/nonexistent/route',
    });

    expect(res.status).toBe(404);
    expect(res.json()).toEqual({
      error: 'Not found - /api/nonexistent/route',
      code: 'NOT_FOUND',
    });
  });

  it('maps malformed JSON, MulterError, JWT errors, and PostgreSQL codes cleanly without Mongoose remnants', async () => {
    // 1. Malformed JSON via real app
    const realApp = createApp();
    const badJsonRes = await injectRequest(realApp, {
      method: 'POST',
      path: '/api/market/bitcoin/convert',
      headers: { 'content-type': 'application/json' },
      body: '{invalid-json',
    });
    expect(badJsonRes.status).toBe(400);
    expect(badJsonRes.json()).toEqual({
      error: 'Invalid JSON payload',
      code: 'INVALID_JSON',
    });
    expect(badJsonRes.json().success).toBeUndefined();

    // 2. Direct middleware mapping tests
    const testApp = express();
    testApp.get('/multer-size', (_req, _res, next) => {
      const err = new Error('File too large') as any;
      err.name = 'MulterError';
      err.code = 'LIMIT_FILE_SIZE';
      next(err);
    });
    testApp.get('/jwt-expired', (_req, _res, next) => {
      const err = new Error('jwt expired') as any;
      err.name = 'TokenExpiredError';
      next(err);
    });
    testApp.get('/pg-unique', (_req, _res, next) => {
      const err = new Error('duplicate key') as any;
      err.name = 'error';
      err.code = '23505';
      next(err);
    });
    testApp.get('/unhandled', (_req, _res, next) => {
      next(new Error('secret database connection string leaked'));
    });
    testApp.use(notFound);
    testApp.use(errorHandler);

    const multerRes = await injectRequest(testApp, { method: 'GET', path: '/multer-size' });
    expect(multerRes.status).toBe(413);
    expect(multerRes.json().code).toBe('FILE_TOO_LARGE');

    const jwtRes = await injectRequest(testApp, { method: 'GET', path: '/jwt-expired' });
    expect(jwtRes.status).toBe(401);
    expect(jwtRes.json().code).toBe('INVALID_TOKEN');

    const pgRes = await injectRequest(testApp, { method: 'GET', path: '/pg-unique' });
    expect(pgRes.status).toBe(400);
    expect(pgRes.json().code).toBe('DUPLICATE_ENTRY');

    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const prodErrRes = await injectRequest(testApp, { method: 'GET', path: '/unhandled' });
      expect(prodErrRes.status).toBe(500);
      expect(prodErrRes.json()).toEqual({
        error: 'Internal server error',
        code: 'INTERNAL_ERROR',
      });
    } finally {
      process.env.NODE_ENV = prevEnv;
    }

    // 3. Static verification: zero Mongoose remnants in middleware
    const errorHandlerSrc = fs.readFileSync(
      path.resolve(__dirname, '../middleware/errorHandler.ts'),
      'utf8'
    );
    expect(errorHandlerSrc).not.toMatch(/CastError|MongoError|Mongoose|ValidationError/);
  });
});

describe('Consolidated StarArc Migration Runner (M-019)', () => {
  it('executes 021_headless_auth_billing.sql and 022_vault_blobs.sql in order, tracks schema_migrations, and is idempotent', async () => {
    const appliedRows = new Map<string, string>();
    const executedQueries: string[] = [];

    const mockClient = {
      query: jest.fn(async (sql: string, params?: any[]) => {
        const trimmed = sql.trim();
        executedQueries.push(trimmed);

        if (trimmed.startsWith('CREATE TABLE IF NOT EXISTS schema_migrations')) {
          return { rows: [] };
        }
        if (trimmed.startsWith('SELECT checksum FROM schema_migrations')) {
          const filename = params?.[0];
          const checksum = appliedRows.get(filename);
          return { rows: checksum ? [{ checksum }] : [] };
        }
        if (trimmed.startsWith('INSERT INTO schema_migrations')) {
          appliedRows.set(params?.[0], params?.[1]);
          return { rows: [] };
        }
        return { rows: [] };
      }),
      release: jest.fn(),
    };

    const mockPool = {
      connect: jest.fn(async () => mockClient),
    };

    const silentLogger = { log: jest.fn() };

    expect(HEADLESS_MIGRATION_MANIFEST).toEqual([
      '021_headless_auth_billing.sql',
      '022_vault_blobs.sql',
      '023_auth_user_locale.sql',
      '024_login_backup_and_totp.sql',
    ]);

    // First run applies all 4 migrations in order inside transactions
    const firstRun = await runStarArcMigrations({
      pool: mockPool,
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
    expect(mockClient.release).toHaveBeenCalledTimes(1);

    const migrationsDir = path.resolve(
      __dirname,
      '../../database/migrations/production_changes'
    );
    const sql021 = fs.readFileSync(
      path.join(migrationsDir, '021_headless_auth_billing.sql'),
      'utf8'
    );
    const sql022 = fs.readFileSync(
      path.join(migrationsDir, '022_vault_blobs.sql'),
      'utf8'
    );
    const sql023 = fs.readFileSync(
      path.join(migrationsDir, '023_auth_user_locale.sql'),
      'utf8'
    );
    const sql024 = fs.readFileSync(
      path.join(migrationsDir, '024_login_backup_and_totp.sql'),
      'utf8'
    );
    expect(appliedRows.get('021_headless_auth_billing.sql')).toBe(computeSha256(sql021));
    expect(appliedRows.get('022_vault_blobs.sql')).toBe(computeSha256(sql022));
    expect(appliedRows.get('023_auth_user_locale.sql')).toBe(computeSha256(sql023));
    expect(appliedRows.get('024_login_backup_and_totp.sql')).toBe(computeSha256(sql024));
    expect(executedQueries.filter((q) => q === 'BEGIN')).toHaveLength(4);
    expect(executedQueries.filter((q) => q === 'COMMIT')).toHaveLength(4);

    // Second run is idempotent and skips all 4
    const secondRun = await runStarArcMigrations({
      pool: mockPool,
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

  it('throws on checksum mismatch and rolls back on SQL failure', async () => {
    const badChecksumPool = {
      connect: async () => ({
        query: async (sql: string, params?: any[]) => {
          if (sql.includes('SELECT checksum FROM schema_migrations')) {
            if (params?.[0] === '021_headless_auth_billing.sql') {
              return { rows: [{ checksum: 'deadbeef' }] };
            }
          }
          return { rows: [] };
        },
        release: jest.fn(),
      }),
    };

    await expect(
      runStarArcMigrations({
        pool: badChecksumPool,
        logger: { log: jest.fn() },
      })
    ).rejects.toThrow(/checksum mismatch/i);

    const queries: string[] = [];
    const failingPool = {
      connect: async () => ({
        query: async (sql: string) => {
          const trimmed = sql.trim();
          queries.push(trimmed);
          if (trimmed.includes('CREATE TABLE IF NOT EXISTS auth_users')) {
            throw new Error('syntax error near auth_users');
          }
          return { rows: [] };
        },
        release: jest.fn(),
      }),
    };

    await expect(
      runStarArcMigrations({
        pool: failingPool,
        logger: { log: jest.fn() },
      })
    ).rejects.toThrow('syntax error near auth_users');
    expect(queries).toContain('BEGIN');
    expect(queries).toContain('ROLLBACK');
    expect(queries).not.toContain('COMMIT');
  });
});

describe('PostgreSQL TLS Configuration (M-007)', () => {
  it('fails fast in production when DATABASE_URL is missing and enforces rejectUnauthorized: true with CA loading', () => {
    expect(() => buildPoolConfig({ NODE_ENV: 'production' })).toThrow(
      /DATABASE_URL environment variable is required in production/
    );

    const prodNoCa = buildPoolConfig({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://user:pass@db.example.com:5432/stararc',
    });
    expect(prodNoCa.ssl).toEqual({ rejectUnauthorized: true });

    const prodInlineCa = buildPoolConfig({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://user:pass@db.example.com:5432/stararc',
      DATABASE_SSL_CA: '-----BEGIN CERTIFICATE-----\\nTESTCA\\n-----END CERTIFICATE-----',
    });
    expect(prodInlineCa.ssl).toEqual({
      rejectUnauthorized: true,
      ca: '-----BEGIN CERTIFICATE-----\nTESTCA\n-----END CERTIFICATE-----',
    });

    const tmpCertPath = path.join(os.tmpdir(), `stararc-test-ca-${Date.now()}.crt`);
    fs.writeFileSync(tmpCertPath, '-----BEGIN CERTIFICATE-----\nFILECA\n-----END CERTIFICATE-----\n');
    try {
      const prodFileCa = buildPoolConfig({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://user:pass@db.example.com:5432/stararc',
        PGSSLROOTCERT: tmpCertPath,
      });
      expect(prodFileCa.ssl).toEqual({
        rejectUnauthorized: true,
        ca: '-----BEGIN CERTIFICATE-----\nFILECA\n-----END CERTIFICATE-----\n',
      });
    } finally {
      fs.unlinkSync(tmpCertPath);
    }

    const devConfig = buildPoolConfig({
      NODE_ENV: 'development',
      DATABASE_URL: 'postgresql://localhost:5432/stararc',
    });
    expect(devConfig.ssl).toBeUndefined();
  });
});

describe('Production HTTPS Redirect ALLOWED_HOSTS Guard (M-017)', () => {
  it('redirects allowlisted hosts to HTTPS and rejects untrusted Host headers with 400', async () => {
    const prevEnv = process.env.NODE_ENV;
    const prevHosts = process.env.ALLOWED_HOSTS;
    const app = createApp();
    process.env.NODE_ENV = 'production';
    process.env.ALLOWED_HOSTS = 'staging-api.stararc.one';

    try {
      const okDefaultHost = await injectRequest(app, {
        method: 'GET',
        path: '/v1/health',
        headers: {
          Host: 'api.stararc.one',
          'X-Forwarded-Proto': 'http',
        },
      });
      expect(okDefaultHost.status).toBe(301);
      expect(okDefaultHost.headers.location).toBe('https://api.stararc.one/v1/health');

      const okEnvHost = await injectRequest(app, {
        method: 'GET',
        path: '/v1/health',
        headers: {
          Host: 'staging-api.stararc.one',
          'X-Forwarded-Proto': 'http',
        },
      });
      expect(okEnvHost.status).toBe(301);
      expect(okEnvHost.headers.location).toBe('https://staging-api.stararc.one/v1/health');

      const evilHost = await injectRequest(app, {
        method: 'GET',
        path: '/v1/health',
        headers: {
          Host: 'evil.example.com',
          'X-Forwarded-Proto': 'http',
        },
      });
      expect(evilHost.status).toBe(400);
      expect(evilHost.headers.location).toBeUndefined();
      expect(evilHost.json()).toEqual({
        error: 'Invalid Host header',
        code: 'INVALID_HOST',
      });

      const missingHost = await injectRequest(app, {
        method: 'GET',
        path: '/v1/health',
        headers: {
          'X-Forwarded-Proto': 'http',
        },
      });
      expect(missingHost.status).toBe(400);
      expect(missingHost.json().code).toBe('INVALID_HOST');
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevHosts === undefined) {
        delete process.env.ALLOWED_HOSTS;
      } else {
        process.env.ALLOWED_HOSTS = prevHosts;
      }
    }
  });
});
