import crypto from 'crypto';
import express from 'express';
import { IncomingMessage, ServerResponse } from 'http';
import { Duplex } from 'stream';
import { QueryResult, QueryResultRow } from 'pg';
import { createApp } from '../app';
import { EmailService } from '../services/emailService';
import { HeadlessAuthService, Queryable } from '../services/headlessAuthService';
import { PlanJwtService } from '../services/planJwtService';
import {
  VaultRetentionCandidate,
  VaultRetentionRepository,
  VaultRetentionService,
} from '../services/vaultRetentionService';

const DAY_MS = 24 * 60 * 60 * 1000;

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
    req.push(null);
  });
}

class InMemoryRetentionRepo implements VaultRetentionRepository {
  public candidates = new Map<string, VaultRetentionCandidate>();
  public historyByUser = new Map<string, string[]>();
  public clearedWarnings: string[] = [];
  public purgedUsers: string[] = [];

  async listVaultRetentionCandidates(): Promise<VaultRetentionCandidate[]> {
    return Array.from(this.candidates.values()).map((c) => ({ ...c }));
  }

  async markDeletionWarningSent(userId: string, sentAt: Date): Promise<void> {
    const c = this.candidates.get(userId);
    if (c) {
      c.deletionWarningSentAt = sentAt;
    }
  }

  async clearDeletionWarning(userId: string): Promise<void> {
    const c = this.candidates.get(userId);
    if (c) {
      c.deletionWarningSentAt = null;
      this.clearedWarnings.push(userId);
    }
  }

  async purgeVault(userId: string): Promise<boolean> {
    this.historyByUser.delete(userId);
    const existed = this.candidates.delete(userId);
    if (existed) {
      this.purgedUsers.push(userId);
    }
    return existed;
  }
}

class InMemoryAccountDeleteDb implements Queryable {
  public users = new Map<string, { id: string; email_normalized: string }>();
  public vaults = new Map<string, { user_id: string }>();
  public vaultHistory = new Map<string, Array<{ id: string; user_id: string }>>();
  public refreshTokens = new Map<string, { id: string; user_id: string; token_hash: string }>();
  public subscriptions = new Map<string, { user_id: string }>();
  public otpCodes = new Map<string, { id: string; email_normalized: string }>();

  async query<T extends QueryResultRow = any>(
    text: string,
    values: unknown[] = []
  ): Promise<QueryResult<T>> {
    const sql = text.replace(/\s+/g, ' ').trim();
    const res = (rows: any[]): QueryResult<T> => ({
      rows,
      command: 'DELETE',
      rowCount: rows.length,
      oid: 0,
      fields: [],
    });

    const [id] = values as [string];

    if (sql.startsWith('DELETE FROM vault_blob_history WHERE user_id = $1')) {
      this.vaultHistory.delete(id);
      return res([]);
    }
    if (sql.startsWith('DELETE FROM vault_blobs WHERE user_id = $1')) {
      this.vaults.delete(id);
      return res([]);
    }
    if (sql.startsWith('DELETE FROM auth_refresh_tokens WHERE user_id = $1')) {
      for (const [k, v] of this.refreshTokens.entries()) {
        if (v.user_id === id) this.refreshTokens.delete(k);
      }
      return res([]);
    }
    if (sql.startsWith('DELETE FROM billing_subscriptions WHERE user_id = $1')) {
      this.subscriptions.delete(id);
      return res([]);
    }
    if (sql.startsWith('DELETE FROM auth_users WHERE id = $1')) {
      const existing = this.users.get(id);
      const existed = this.users.delete(id);
      return res(existed && existing ? [{ id, email_normalized: existing.email_normalized }] : []);
    }
    if (sql.startsWith('DELETE FROM auth_otp_codes WHERE email_normalized = $1')) {
      for (const [k, v] of this.otpCodes.entries()) {
        if (v.email_normalized === id) this.otpCodes.delete(k);
      }
      return res([]);
    }
    if (sql.startsWith('SELECT id, user_id, family_id, expires_at, rotated_at, revoked_at FROM auth_refresh_tokens')) {
      return res([]);
    }
    throw new Error(`Unhandled SQL in InMemoryAccountDeleteDb: ${sql}`);
  }
}

describe('VaultRetentionService (90-day retention & 14-day warning)', () => {
  const baseNow = new Date('2026-12-01T12:00:00Z').getTime();

  test('warns at day >= 76 once, purges vault + history at day > 90, and skips active/resubscribed users', async () => {
    const repo = new InMemoryRetentionRepo();
    const sentWarnings: Array<{ email: string; daysRemaining: number; deleteDateIso: string }> = [];
    const emailService = {
      sendVaultDeletionWarning: jest.fn(
        async (email: string, daysRemaining: number, deleteDateIso: string) => {
          sentWarnings.push({ email, daysRemaining, deleteDateIso });
        }
      ),
    };

    // 1. Canceled 50 days ago -> neither warned nor purged
    repo.candidates.set('user-day50', {
      userId: 'user-day50',
      email: 'day50@example.ch',
      plan: 'free',
      status: 'canceled',
      currentPeriodEnd: new Date(baseNow - 50 * DAY_MS),
      subscriptionUpdatedAt: new Date(baseNow - 50 * DAY_MS),
      deletionWarningSentAt: null,
    });

    // 2. Canceled 76 days ago (14 days remaining) -> warn once
    repo.candidates.set('user-day76', {
      userId: 'user-day76',
      email: 'day76@example.ch',
      plan: 'free',
      status: 'canceled',
      currentPeriodEnd: new Date(baseNow - 76 * DAY_MS),
      subscriptionUpdatedAt: new Date(baseNow - 76 * DAY_MS),
      deletionWarningSentAt: null,
    });

    // 3. Canceled 82 days ago, already warned -> do NOT warn again, do NOT purge yet
    repo.candidates.set('user-day82-warned', {
      userId: 'user-day82-warned',
      email: 'day82@example.ch',
      plan: 'free',
      status: 'canceled',
      currentPeriodEnd: new Date(baseNow - 82 * DAY_MS),
      subscriptionUpdatedAt: new Date(baseNow - 82 * DAY_MS),
      deletionWarningSentAt: new Date(baseNow - 6 * DAY_MS),
    });

    // 4. Canceled 91 days ago -> purge vault_blobs + vault_blob_history
    repo.candidates.set('user-day91', {
      userId: 'user-day91',
      email: 'day91@example.ch',
      plan: 'free',
      status: 'canceled',
      currentPeriodEnd: new Date(baseNow - 91 * DAY_MS),
      subscriptionUpdatedAt: new Date(baseNow - 91 * DAY_MS),
      deletionWarningSentAt: new Date(baseNow - 15 * DAY_MS),
    });
    repo.historyByUser.set('user-day91', ['hist-1', 'hist-2']);

    // 5. Resubscribed Nova active user with stale warning timestamp -> skip & clear warning
    repo.candidates.set('user-resubscribed', {
      userId: 'user-resubscribed',
      email: 'resub@example.ch',
      plan: 'nova',
      status: 'active',
      currentPeriodEnd: new Date(baseNow + 300 * DAY_MS),
      subscriptionUpdatedAt: new Date(baseNow - 1 * DAY_MS),
      deletionWarningSentAt: new Date(baseNow - 10 * DAY_MS),
    });

    // 6. Trialing Galaxy user -> skip
    repo.candidates.set('user-trialing', {
      userId: 'user-trialing',
      email: 'trial@example.ch',
      plan: 'galaxy',
      status: 'trialing',
      currentPeriodEnd: new Date(baseNow + 14 * DAY_MS),
      subscriptionUpdatedAt: new Date(baseNow),
      deletionWarningSentAt: null,
    });

    const service = new VaultRetentionService({
      repository: repo,
      emailService,
      nowProvider: () => baseNow,
    });

    const sweep1 = await service.runRetentionSweep();
    expect(sweep1.scannedCount).toBe(6);
    expect(sweep1.warnedCount).toBe(1);
    expect(sweep1.purgedCount).toBe(1);
    expect(sweep1.skippedResubscribedCount).toBe(2);
    expect(sweep1.errors).toHaveLength(0);

    // Verify warning sent to day76 user with 14 days remaining
    expect(sentWarnings).toHaveLength(1);
    expect(sentWarnings[0]?.email).toBe('day76@example.ch');
    expect(sentWarnings[0]?.daysRemaining).toBe(14);
    expect(repo.candidates.get('user-day76')?.deletionWarningSentAt).toBeInstanceOf(Date);

    // Verify day91 vault + history purged
    expect(repo.purgedUsers).toEqual(['user-day91']);
    expect(repo.candidates.has('user-day91')).toBe(false);
    expect(repo.historyByUser.has('user-day91')).toBe(false);

    // Verify resubscribed user's stale warning was cleared and vault preserved
    expect(repo.clearedWarnings).toEqual(['user-resubscribed']);
    expect(repo.candidates.get('user-resubscribed')?.deletionWarningSentAt).toBeNull();
    expect(repo.candidates.has('user-resubscribed')).toBe(true);
    expect(repo.candidates.has('user-day50')).toBe(true);
    expect(repo.candidates.has('user-day82-warned')).toBe(true);

    // Second sweep immediately after must be idempotent (0 new warnings, 0 purges)
    const sweep2 = await service.runRetentionSweep();
    expect(sweep2.warnedCount).toBe(0);
    expect(sweep2.purgedCount).toBe(0);
    expect(emailService.sendVaultDeletionWarning).toHaveBeenCalledTimes(1);
  });

  test('does NOT treat plan=free with status=active as resubscribed paid subscriber', async () => {
    const repo = new InMemoryRetentionRepo();
    const emailService = {
      sendVaultDeletionWarning: jest.fn(async () => undefined),
    };
    repo.candidates.set('user-free-active', {
      userId: 'user-free-active',
      email: 'free-active@example.ch',
      plan: 'free',
      status: 'active',
      currentPeriodEnd: null,
      subscriptionUpdatedAt: new Date(baseNow - 10 * DAY_MS),
      deletionWarningSentAt: new Date(baseNow - 2 * DAY_MS),
    });

    const service = new VaultRetentionService({
      repository: repo,
      emailService,
      nowProvider: () => baseNow,
    });

    const sweep = await service.runRetentionSweep();
    expect(sweep.skippedResubscribedCount).toBe(0);
    expect(repo.clearedWarnings).toEqual([]);
  });

  test('EmailService.sendVaultDeletionWarning works cleanly in test transport for DE and EN', async () => {
    const emailSvc = new EmailService();
    await expect(
      emailSvc.sendVaultDeletionWarning('user@example.ch', 14, '2027-03-01', 'de')
    ).resolves.toBeUndefined();
    await expect(
      emailSvc.sendVaultDeletionWarning('user@example.ch', 14, '2027-03-01', 'en')
    ).resolves.toBeUndefined();
  });
});

describe('DELETE /v1/auth/account', () => {
  let jwtService: PlanJwtService;
  let db: InMemoryAccountDeleteDb;
  let app: express.Express;

  beforeEach(() => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    jwtService = new PlanJwtService({ privateKeyPem: privateKey, publicKeyPem: publicKey });
    db = new InMemoryAccountDeleteDb();
    const authService = new HeadlessAuthService({
      db,
      planJwtService: jwtService,
      emailService: { sendOtpCode: jest.fn(async () => undefined) },
    });
    app = createApp({
      authService,
      planJwtService: jwtService,
    });
  });

  test('rejects unauthenticated DELETE /v1/auth/account with 401', async () => {
    const res = await injectRequest(app, {
      method: 'DELETE',
      path: '/v1/auth/account',
    });
    expect(res.status).toBe(401);
    expect(res.json().code).toBe('MISSING_TOKEN');
  });

  test('deletes user account along with vault_blobs, vault_blob_history, refresh tokens, and subscription', async () => {
    const userId = crypto.randomUUID();
    db.users.set(userId, { id: userId, email_normalized: 'delete-me@example.ch' });
    db.vaults.set(userId, { user_id: userId });
    db.vaultHistory.set(userId, [{ id: crypto.randomUUID(), user_id: userId }]);
    db.refreshTokens.set('rt-1', { id: 'rt-1', user_id: userId, token_hash: 'hash-1' });
    db.subscriptions.set(userId, { user_id: userId });
    db.otpCodes.set('otp-1', { id: 'otp-1', email_normalized: 'delete-me@example.ch' });

    const { token } = jwtService.signPlanToken(userId, {
      plan: 'nova',
      status: 'active',
      currentPeriodEnd: new Date(Date.now() + 30 * DAY_MS),
    });

    const delRes = await injectRequest(app, {
      method: 'DELETE',
      path: '/v1/auth/account',
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(delRes.status).toBe(200);
    expect(delRes.json()).toEqual({ ok: true, deleted: true });
    expect(db.users.has(userId)).toBe(false);
    expect(db.vaults.has(userId)).toBe(false);
    expect(db.vaultHistory.has(userId)).toBe(false);
    expect(db.refreshTokens.size).toBe(0);
    expect(db.subscriptions.has(userId)).toBe(false);
    expect(db.otpCodes.size).toBe(0);

    // Subsequent refresh attempt with old token fails
    const refreshRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/refresh',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: 'any-old-token' }),
    });
    expect(refreshRes.status).toBe(401);
  });

  test('rolls back transaction and releases client when deleteAccount fails mid-flight on Pool', async () => {
    const executedSql: string[] = [];
    const release = jest.fn();
    const fakeClient = {
      query: jest.fn(async (sql: string) => {
        const normalized = sql.replace(/\s+/g, ' ').trim();
        executedSql.push(normalized);
        if (normalized.startsWith('DELETE FROM auth_refresh_tokens')) {
          throw new Error('simulated DB failure mid-delete');
        }
        return { rows: [], command: 'OK', rowCount: 0, oid: 0, fields: [] };
      }),
      release,
    };
    const fakePool = {
      query: jest.fn(),
      connect: jest.fn(async () => fakeClient),
    } as any;

    const authService = new HeadlessAuthService({
      db: fakePool,
      planJwtService: jwtService,
      emailService: { sendOtpCode: jest.fn(async () => undefined) },
    });

    await expect(authService.deleteAccount(crypto.randomUUID())).rejects.toThrow(
      'simulated DB failure mid-delete'
    );
    expect(executedSql[0]).toBe('BEGIN');
    expect(executedSql).toContain('ROLLBACK');
    expect(executedSql).not.toContain('COMMIT');
    expect(release).toHaveBeenCalledTimes(1);
  });
});
