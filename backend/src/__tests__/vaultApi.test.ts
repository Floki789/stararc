import crypto from 'crypto';
import express from 'express';
import { IncomingMessage, ServerResponse } from 'http';
import { Duplex } from 'stream';
import { createApp } from '../app';
import { PlanJwtService, PlanTier, SubscriptionStatus } from '../services/planJwtService';
import {
  MAX_VAULT_HISTORY_VERSIONS,
  PutVaultPreconditions,
  VaultHeader,
  VaultHistoryItem,
  VaultHistoryRecord,
  VaultRecord,
  VaultRepository,
  VaultService,
  VaultSubscriptionRecord,
} from '../services/vaultService';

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

function normalizeEtag(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed === '*') return '*';
  return trimmed.replace(/^W\//i, '').replace(/^"(.*)"$/, '$1').trim() || undefined;
}

class InMemoryVaultRepository implements VaultRepository {
  public deletedUsers = new Set<string>();
  public subscriptions = new Map<string, VaultSubscriptionRecord>();
  public vaults = new Map<string, VaultRecord>();
  public history = new Map<string, VaultHistoryRecord[]>();

  async userExists(userId: string): Promise<boolean> {
    return !this.deletedUsers.has(userId);
  }

  async getSubscription(userId: string): Promise<VaultSubscriptionRecord | null> {
    return this.subscriptions.get(userId) ?? null;
  }

  async getVault(userId: string): Promise<VaultRecord | null> {
    return this.vaults.get(userId) ?? null;
  }

  async putVaultAtomic(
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
    const existing = this.vaults.get(userId) ?? null;

    if (!existing) {
      if (ifMatch && ifMatch !== '*') {
        return { ok: false, currentVault: null };
      }
      const created: VaultRecord = {
        userId,
        ciphertext: input.ciphertext,
        header: input.header,
        etag: input.etag,
        snapshotVersion: input.snapshotVersion,
        sizeBytes: input.sizeBytes,
        updatedAt: new Date().toISOString(),
      };
      this.vaults.set(userId, created);
      return { ok: true, vault: created, created: true };
    }

    if (ifNoneMatch === '*') {
      return { ok: false, currentVault: existing };
    }

    if (!ifMatch || (ifMatch !== '*' && ifMatch !== existing.etag)) {
      return { ok: false, currentVault: existing };
    }

    const hist = this.history.get(userId) ?? [];
    hist.unshift({
      id: crypto.randomUUID(),
      userId,
      ciphertext: existing.ciphertext,
      header: existing.header,
      etag: existing.etag,
      snapshotVersion: existing.snapshotVersion,
      sizeBytes: existing.sizeBytes,
      createdAt: new Date().toISOString(),
    });
    this.history.set(userId, hist.slice(0, MAX_VAULT_HISTORY_VERSIONS));

    const updated: VaultRecord = {
      userId,
      ciphertext: input.ciphertext,
      header: input.header,
      etag: input.etag,
      snapshotVersion: input.snapshotVersion,
      sizeBytes: input.sizeBytes,
      updatedAt: new Date().toISOString(),
    };
    this.vaults.set(userId, updated);
    return { ok: true, vault: updated, created: false };
  }

  async deleteVault(userId: string): Promise<boolean> {
    this.history.delete(userId);
    return this.vaults.delete(userId);
  }

  async listHistory(userId: string): Promise<VaultHistoryItem[]> {
    const hist = this.history.get(userId) ?? [];
    return hist.slice(0, MAX_VAULT_HISTORY_VERSIONS).map((h) => ({
      id: h.id,
      etag: h.etag,
      snapshotVersion: h.snapshotVersion,
      sizeBytes: h.sizeBytes,
      createdAt: h.createdAt,
    }));
  }

  async restoreFromHistory(
    userId: string,
    historyId: string,
    newEtag: string
  ): Promise<VaultRecord | null> {
    const hist = this.history.get(userId) ?? [];
    const target = hist.find((h) => h.id === historyId);
    if (!target) return null;

    const current = this.vaults.get(userId);
    const nextVersion = Math.max(current?.snapshotVersion ?? 0, target.snapshotVersion) + 1;
    if (current) {
      hist.unshift({
        id: crypto.randomUUID(),
        userId,
        ciphertext: current.ciphertext,
        header: current.header,
        etag: current.etag,
        snapshotVersion: current.snapshotVersion,
        sizeBytes: current.sizeBytes,
        createdAt: new Date().toISOString(),
      });
      this.history.set(userId, hist.slice(0, MAX_VAULT_HISTORY_VERSIONS));
    }

    const restored: VaultRecord = {
      userId,
      ciphertext: target.ciphertext,
      header: target.header,
      etag: newEtag,
      snapshotVersion: nextVersion,
      sizeBytes: target.sizeBytes,
      updatedAt: new Date().toISOString(),
    };
    this.vaults.set(userId, restored);
    return restored;
  }
}

function makeSamplePayload(version = 1, ciphertext = 'ZW5jcnlwdGVkLWRhdGE=') {
  return {
    snapshotVersion: version,
    ciphertext,
    header: {
      magic: 'STARARC_VAULT',
      formatVersion: 2 as const,
      kdf: { alg: 'PBKDF2-SHA256', iterations: 600000, salt: 'c2FsdDEyMzQ1Njc4OTAxMg==' },
      cipher: 'AES-256-GCM',
      wrappedDekByPassword: { iv: 'aXYxMjM0NTY3ODkwMTI=', ciphertext: 'd3JhcHBlZGRlaw==' },
      iv: 'aXYxMjM0NTY3ODkwMTI=',
      compression: 'none' as const,
      deviceId: 'dev_test_1',
    },
  };
}

describe('StarArc Cloud Vault API (/api/vault)', () => {
  let jwtService: PlanJwtService;
  let repo: InMemoryVaultRepository;
  let nowMs: number;
  let app: express.Express;

  const signToken = (
    userId: string,
    plan: PlanTier,
    status: SubscriptionStatus,
    currentPeriodEnd: Date | null = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
  ) =>
    jwtService.signPlanToken(userId, { plan, status, currentPeriodEnd }, Math.floor(nowMs / 1000))
      .token;

  beforeEach(() => {
    nowMs = Date.now();
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    jwtService = new PlanJwtService({ privateKeyPem: privateKey, publicKeyPem: publicKey });
    repo = new InMemoryVaultRepository();
    const vaultService = new VaultService({
      repository: repo,
      nowProvider: () => nowMs,
    });
    app = createApp({
      planJwtService: jwtService,
      vaultService,
    });
  });

  test('rejects unauthenticated requests with 401', async () => {
    const res = await injectRequest(app, { method: 'GET', path: '/api/vault/meta' });
    expect(res.status).toBe(401);
    expect(res.json().code).toBe('MISSING_TOKEN');
  });

  test('rejects Free tier users with 403 VAULT_PLAN_REQUIRED', async () => {
    const userId = crypto.randomUUID();
    repo.subscriptions.set(userId, {
      plan: 'free',
      status: 'inactive',
      currentPeriodEnd: null,
      updatedAt: new Date(nowMs),
    });
    const token = signToken(userId, 'free', 'inactive', null);

    const metaRes = await injectRequest(app, {
      method: 'GET',
      path: '/api/vault/meta',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(metaRes.status).toBe(403);
    expect(metaRes.json().code).toBe('VAULT_PLAN_REQUIRED');

    const putRes = await injectRequest(app, {
      method: 'PUT',
      path: '/api/vault',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'If-None-Match': '*',
      },
      body: JSON.stringify(makeSamplePayload(1)),
    });
    expect(putRes.status).toBe(403);
    expect(putRes.json().code).toBe('VAULT_PLAN_REQUIRED');
  });

  test('supports full lifecycle: empty -> PUT If-None-Match:* -> GET meta/vault -> PUT If-Match -> 409 conflict -> DELETE', async () => {
    const userId = crypto.randomUUID();
    repo.subscriptions.set(userId, {
      plan: 'nova',
      status: 'active',
      currentPeriodEnd: new Date(nowMs + 30 * 86400_000),
      updatedAt: new Date(nowMs),
    });
    const token = signToken(userId, 'nova', 'active');

    // 1. Initial GET returns { vault: null }
    const emptyRes = await injectRequest(app, {
      method: 'GET',
      path: '/api/vault',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.json().vault).toBeNull();

    const emptyMeta = await injectRequest(app, {
      method: 'GET',
      path: '/api/vault/meta',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(emptyMeta.status).toBe(200);
    expect(emptyMeta.json().exists).toBe(false);

    // 2. First PUT with If-None-Match: *
    const put1 = await injectRequest(app, {
      method: 'PUT',
      path: '/api/vault',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'If-None-Match': '*',
      },
      body: JSON.stringify(makeSamplePayload(1, 'Y2lwaGVyLXYx')),
    });
    expect(put1.status).toBe(200);
    const etag1 = put1.json().etag;
    expect(etag1).toBeTruthy();
    expect(put1.headers.etag).toBe(`"${etag1}"`);

    // 3. Second PUT with If-None-Match: * returns 409 with current vault
    const dupCreate = await injectRequest(app, {
      method: 'PUT',
      path: '/api/vault',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'If-None-Match': '*',
      },
      body: JSON.stringify(makeSamplePayload(2, 'Y2lwaGVyLXYy')),
    });
    expect(dupCreate.status).toBe(409);
    expect(dupCreate.json().code).toBe('VAULT_CONFLICT');
    expect(dupCreate.json().vault.etag).toBe(etag1);
    expect(dupCreate.json().vault.ciphertext).toBe('Y2lwaGVyLXYx');

    // 4. PUT with stale If-Match returns 409 with current vault
    const stalePut = await injectRequest(app, {
      method: 'PUT',
      path: '/api/vault',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'If-Match': '"wrong-etag"',
      },
      body: JSON.stringify(makeSamplePayload(2, 'Y2lwaGVyLXYy')),
    });
    expect(stalePut.status).toBe(409);
    expect(stalePut.json().vault.etag).toBe(etag1);

    // 5. PUT with matching If-Match succeeds
    const put2 = await injectRequest(app, {
      method: 'PUT',
      path: '/api/vault',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'If-Match': `"${etag1}"`,
      },
      body: JSON.stringify(makeSamplePayload(2, 'Y2lwaGVyLXYy')),
    });
    expect(put2.status).toBe(200);
    const etag2 = put2.json().etag;
    expect(etag2).not.toBe(etag1);

    // 6. GET /api/vault returns latest without duplicating ciphertext under a nested vault key
    const getRes = await injectRequest(app, {
      method: 'GET',
      path: '/api/vault',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(getRes.status).toBe(200);
    expect(getRes.json().etag).toBe(etag2);
    expect(getRes.json().ciphertext).toBe('Y2lwaGVyLXYy');
    expect(getRes.json().snapshotVersion).toBe(2);
    expect(getRes.json().vault).toBeUndefined();

    // 7. DELETE removes vault and history
    const delRes = await injectRequest(app, {
      method: 'DELETE',
      path: '/api/vault',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(delRes.status).toBe(200);
    expect(delRes.json().deleted).toBe(true);

    const afterDel = await injectRequest(app, {
      method: 'GET',
      path: '/api/vault',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(afterDel.json().vault).toBeNull();
  });

  test('keeps rolling history of last 5 versions and supports restore', async () => {
    const userId = crypto.randomUUID();
    repo.subscriptions.set(userId, {
      plan: 'galaxy',
      status: 'active',
      currentPeriodEnd: new Date(nowMs + 30 * 86400_000),
      updatedAt: new Date(nowMs),
    });
    const token = signToken(userId, 'galaxy', 'active');

    let currentEtag: string | undefined;
    for (let v = 1; v <= 8; v++) {
      const res = await injectRequest(app, {
        method: 'PUT',
        path: '/api/vault',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          ...(v === 1 ? { 'If-None-Match': '*' } : { 'If-Match': currentEtag! }),
        },
        body: JSON.stringify(makeSamplePayload(v, `Y2lwaGVyLXY=${v}`)),
      });
      expect(res.status).toBe(200);
      currentEtag = res.json().etag;
    }

    const histRes = await injectRequest(app, {
      method: 'GET',
      path: '/api/vault/history',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(histRes.status).toBe(200);
    const versions = histRes.json().versions;
    expect(versions).toHaveLength(5);
    // Most recent archived versions should be v7..v3
    expect(versions.map((v: any) => v.snapshotVersion)).toEqual([7, 6, 5, 4, 3]);

    // Restore v5
    const v5 = versions.find((v: any) => v.snapshotVersion === 5);
    const restoreRes = await injectRequest(app, {
      method: 'POST',
      path: `/api/vault/history/${v5.id}/restore`,
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.json().ciphertext).toBe('Y2lwaGVyLXY=5');
    expect(restoreRes.json().snapshotVersion).toBe(9);
    expect(restoreRes.json().vault).toBeUndefined();

    // Non-UUID historyId returns clean 400 INVALID_HISTORY_ID (never 500 PG 22P02)
    const badIdRes = await injectRequest(app, {
      method: 'POST',
      path: '/api/vault/history/not-a-valid-uuid/restore',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(badIdRes.status).toBe(400);
    expect(badIdRes.json().code).toBe('INVALID_HISTORY_ID');
  });

  test('validates Envelope v2 header structure (kdf & wrappedDekByPassword)', async () => {
    const userId = crypto.randomUUID();
    repo.subscriptions.set(userId, {
      plan: 'nova',
      status: 'active',
      currentPeriodEnd: new Date(nowMs + 30 * 86400_000),
      updatedAt: new Date(nowMs),
    });
    const token = signToken(userId, 'nova', 'active');

    const badPayload = makeSamplePayload(1);
    delete (badPayload.header as any).wrappedDekByPassword;

    const res = await injectRequest(app, {
      method: 'PUT',
      path: '/api/vault',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'If-None-Match': '*',
      },
      body: JSON.stringify(badPayload),
    });
    expect(res.status).toBe(400);
    expect(res.json().code).toBe('INVALID_VAULT_HEADER');
  });

  test('canceled subscription is read-only for 90 days (GET allowed, PUT 403), then denied after 90 days', async () => {
    const userId = crypto.randomUUID();
    const canceledAt = new Date(nowMs - 30 * 86400_000); // 30 days ago
    repo.subscriptions.set(userId, {
      plan: 'nova',
      status: 'active',
      currentPeriodEnd: new Date(nowMs + 30 * 86400_000),
      updatedAt: new Date(nowMs),
    });
    const activeToken = signToken(userId, 'nova', 'active');

    // Upload vault while active
    const put1 = await injectRequest(app, {
      method: 'PUT',
      path: '/api/vault',
      headers: {
        Authorization: `Bearer ${activeToken}`,
        'Content-Type': 'application/json',
        'If-None-Match': '*',
      },
      body: JSON.stringify(makeSamplePayload(1, 'Y2lwaGVyLW9r')),
    });
    expect(put1.status).toBe(200);
    const etag = put1.json().etag;

    // Now cancel subscription 30 days ago -> Stripe webhook sets plan='free', status='canceled' -> read-only
    repo.subscriptions.set(userId, {
      plan: 'free',
      status: 'canceled',
      currentPeriodEnd: canceledAt,
      updatedAt: canceledAt,
    });
    const canceledToken = signToken(userId, 'free', 'canceled', canceledAt);

    const getRes = await injectRequest(app, {
      method: 'GET',
      path: '/api/vault',
      headers: { Authorization: `Bearer ${canceledToken}` },
    });
    expect(getRes.status).toBe(200);
    expect(getRes.json().accessMode).toBe('read_only');
    expect(getRes.json().ciphertext).toBe('Y2lwaGVyLW9r');

    const putBlocked = await injectRequest(app, {
      method: 'PUT',
      path: '/api/vault',
      headers: {
        Authorization: `Bearer ${canceledToken}`,
        'Content-Type': 'application/json',
        'If-Match': etag,
      },
      body: JSON.stringify(makeSamplePayload(2, 'Y2lwaGVyLW5ldw==')),
    });
    expect(putBlocked.status).toBe(403);
    expect(putBlocked.json().code).toBe('VAULT_READ_ONLY');

    // Advance past 90-day retention window -> denied
    const expiredAt = new Date(nowMs - 95 * 86400_000);
    repo.subscriptions.set(userId, {
      plan: 'nova',
      status: 'canceled',
      currentPeriodEnd: expiredAt,
      updatedAt: expiredAt,
    });
    const getExpired = await injectRequest(app, {
      method: 'GET',
      path: '/api/vault',
      headers: { Authorization: `Bearer ${canceledToken}` },
    });
    expect(getExpired.status).toBe(403);
  });

  test('enforces 10 MB payload limit and PUT rate limit', async () => {
    const userId = crypto.randomUUID();
    repo.subscriptions.set(userId, {
      plan: 'nova',
      status: 'active',
      currentPeriodEnd: new Date(nowMs + 30 * 86400_000),
      updatedAt: new Date(nowMs),
    });
    const token = signToken(userId, 'nova', 'active');

    // Oversized payload (> 10 MB)
    const bigPayload = JSON.stringify(makeSamplePayload(1, 'A'.repeat(10 * 1024 * 1024 + 1024)));
    const tooLargeRes = await injectRequest(app, {
      method: 'PUT',
      path: '/api/vault',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'If-None-Match': '*',
      },
      body: bigPayload,
    });
    expect(tooLargeRes.status).toBe(413);
    expect(tooLargeRes.json().code).toBe('VAULT_TOO_LARGE');

    // Rate-limited app instance (max 2 PUTs per minute)
    const rateLimitedApp = createApp({
      planJwtService: jwtService,
      vaultService: new VaultService({ repository: repo, nowProvider: () => nowMs }),
      vaultPutRateLimitPerMinute: 2,
    });

    const r1 = await injectRequest(rateLimitedApp, {
      method: 'PUT',
      path: '/api/vault',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'If-None-Match': '*',
      },
      body: JSON.stringify(makeSamplePayload(1)),
    });
    expect(r1.status).toBe(200);

    const r2 = await injectRequest(rateLimitedApp, {
      method: 'PUT',
      path: '/api/vault',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'If-Match': r1.json().etag,
      },
      body: JSON.stringify(makeSamplePayload(2)),
    });
    expect(r2.status).toBe(200);

    const r3 = await injectRequest(rateLimitedApp, {
      method: 'PUT',
      path: '/api/vault',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'If-Match': r2.json().etag,
      },
      body: JSON.stringify(makeSamplePayload(3)),
    });
    expect(r3.status).toBe(429);
    expect(r3.json().code).toBe('VAULT_RATE_LIMITED');
  });

  test('allows CORS preflight from https://app.stararc.one with PUT, DELETE, If-Match, If-None-Match', async () => {
    const preflight = await injectRequest(app, {
      method: 'OPTIONS',
      path: '/api/vault',
      headers: {
        Origin: 'https://app.stararc.one',
        'Access-Control-Request-Method': 'PUT',
        'Access-Control-Request-Headers': 'Authorization, Content-Type, If-Match, If-None-Match',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe('https://app.stararc.one');
    expect(preflight.headers['access-control-allow-methods']).toContain('PUT');
    expect(preflight.headers['access-control-allow-methods']).toContain('DELETE');
    expect(preflight.headers['access-control-allow-headers']).toContain('If-Match');
    expect(preflight.headers['access-control-allow-headers']).toContain('If-None-Match');
  });

  test('fails closed with 401 ACCOUNT_NOT_FOUND when auth_users row no longer exists (M-016)', async () => {
    const userId = crypto.randomUUID();
    const token = signToken(userId, 'nova', 'active');

    // Simulate deleted account (auth_users row gone, billing_subscriptions cascaded)
    repo.deletedUsers.add(userId);

    const metaRes = await injectRequest(app, {
      method: 'GET',
      path: '/api/vault/meta',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(metaRes.status).toBe(401);
    expect(metaRes.json().code).toBe('ACCOUNT_NOT_FOUND');

    const putRes = await injectRequest(app, {
      method: 'PUT',
      path: '/api/vault',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'If-None-Match': '*',
      },
      body: JSON.stringify(makeSamplePayload(1)),
    });
    expect(putRes.status).toBe(401);
    expect(putRes.json().code).toBe('ACCOUNT_NOT_FOUND');
  });

  test('aligns JWT-fallback past_due check with 7-day PAST_DUE_GRACE_SECONDS window (M-012)', async () => {
    const DAY_MS = 24 * 60 * 60 * 1000;

    // 1. past_due within 7-day grace (3 days past period end) -> read_write
    const userWithinGrace = crypto.randomUUID();
    const graceToken = signToken(
      userWithinGrace,
      'nova',
      'past_due',
      new Date(nowMs - 3 * DAY_MS)
    );
    const putGrace = await injectRequest(app, {
      method: 'PUT',
      path: '/api/vault',
      headers: {
        Authorization: `Bearer ${graceToken}`,
        'Content-Type': 'application/json',
        'If-None-Match': '*',
      },
      body: JSON.stringify(makeSamplePayload(1)),
    });
    expect(putGrace.status).toBe(200);

    // 2. past_due past 7-day grace (10 days past period end, within 90d retention) -> read_only
    const userPastGrace = crypto.randomUUID();
    const pastGraceToken = jwtService.signPlanToken(
      userPastGrace,
      { plan: 'nova', status: 'past_due', currentPeriodEnd: new Date(nowMs - 10 * DAY_MS) },
      Math.floor(nowMs / 1000)
    ).token;

    const getPastGrace = await injectRequest(app, {
      method: 'GET',
      path: '/api/vault',
      headers: { Authorization: `Bearer ${pastGraceToken}` },
    });
    expect(getPastGrace.status).toBe(200);
    expect(getPastGrace.json().accessMode).toBe('read_only');

    const putPastGrace = await injectRequest(app, {
      method: 'PUT',
      path: '/api/vault',
      headers: {
        Authorization: `Bearer ${pastGraceToken}`,
        'Content-Type': 'application/json',
        'If-None-Match': '*',
      },
      body: JSON.stringify(makeSamplePayload(1)),
    });
    expect(putPastGrace.status).toBe(403);
    expect(putPastGrace.json().code).toBe('VAULT_READ_ONLY');

    // 3. past_due past 90-day retention (95 days past period end) -> denied
    const userExpired = crypto.randomUUID();
    const expiredToken = jwtService.signPlanToken(
      userExpired,
      { plan: 'nova', status: 'past_due', currentPeriodEnd: new Date(nowMs - 95 * DAY_MS) },
      Math.floor(nowMs / 1000)
    ).token;

    const getExpired = await injectRequest(app, {
      method: 'GET',
      path: '/api/vault',
      headers: { Authorization: `Bearer ${expiredToken}` },
    });
    expect(getExpired.status).toBe(403);
    expect(getExpired.json().code).toBe('VAULT_PLAN_REQUIRED');
  });

  test('enforces strict VaultHeader property allowlist and rejects unknown keys with 400 (M-024)', async () => {
    const userId = crypto.randomUUID();
    repo.subscriptions.set(userId, {
      plan: 'nova',
      status: 'active',
      currentPeriodEnd: new Date(nowMs + 30 * 86400_000),
      updatedAt: new Date(nowMs),
    });
    const token = signToken(userId, 'nova', 'active');

    // Unknown top-level header property
    const badTopLevel = makeSamplePayload(1);
    (badTopLevel.header as any).unexpectedField = 'evil';
    const res1 = await injectRequest(app, {
      method: 'PUT',
      path: '/api/vault',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'If-None-Match': '*',
      },
      body: JSON.stringify(badTopLevel),
    });
    expect(res1.status).toBe(400);
    expect(res1.json().code).toBe('INVALID_VAULT_HEADER');

    // Unknown nested kdf property
    const badKdf = makeSamplePayload(1);
    (badKdf.header.kdf as any).injected = true;
    const res2 = await injectRequest(app, {
      method: 'PUT',
      path: '/api/vault',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'If-None-Match': '*',
      },
      body: JSON.stringify(badKdf),
    });
    expect(res2.status).toBe(400);
    expect(res2.json().code).toBe('INVALID_VAULT_HEADER');

    // Unknown nested wrappedDekByRecovery property
    const badRecovery = makeSamplePayload(1);
    (badRecovery.header as any).wrappedDekByRecovery = {
      iv: 'aXYxMjM0NTY3ODkwMTI=',
      ciphertext: 'cmVjb3Zlcnk=',
      extra: 'nope',
    };
    const res3 = await injectRequest(app, {
      method: 'PUT',
      path: '/api/vault',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'If-None-Match': '*',
      },
      body: JSON.stringify(badRecovery),
    });
    expect(res3.status).toBe(400);
    expect(res3.json().code).toBe('INVALID_VAULT_HEADER');

    // Valid allowlisted header including wrappedDekByRecovery succeeds
    const validWithRecovery = makeSamplePayload(1);
    (validWithRecovery.header as any).wrappedDekByRecovery = {
      iv: 'aXYxMjM0NTY3ODkwMTI=',
      ciphertext: 'cmVjb3Zlcnk=',
    };
    const res4 = await injectRequest(app, {
      method: 'PUT',
      path: '/api/vault',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'If-None-Match': '*',
      },
      body: JSON.stringify(validWithRecovery),
    });
    expect(res4.status).toBe(200);
  });
});
