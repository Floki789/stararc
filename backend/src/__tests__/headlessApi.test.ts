import crypto from 'crypto';
import express from 'express';
import { IncomingMessage, ServerResponse } from 'http';
import { Duplex } from 'stream';
import { QueryResult, QueryResultRow } from 'pg';
import Stripe from 'stripe';
import { createApp } from '../app';
import { HeadlessAuthService, Queryable } from '../services/headlessAuthService';
import { HeadlessBillingService } from '../services/headlessBillingService';
import { PlanJwtService, PlanTier, SubscriptionStatus } from '../services/planJwtService';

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

interface UserRow {
  id: string;
  email_normalized: string;
  stripe_customer_id: string | null;
  locale: 'de' | 'en';
}

interface OtpRow {
  id: string;
  email_normalized: string;
  code_hash: string;
  attempts: number;
  expires_at: Date;
  consumed_at: Date | null;
  ip_hash: string;
  created_at: Date;
}

interface RefreshRow {
  id: string;
  user_id: string;
  family_id: string;
  token_hash: string;
  expires_at: Date;
  rotated_at: Date | null;
  revoked_at: Date | null;
  created_at: Date;
}

interface SubscriptionRow {
  user_id: string;
  stripe_subscription_id: string | null;
  plan: PlanTier;
  status: SubscriptionStatus;
  current_period_end: Date | null;
  cancel_at_period_end: boolean;
}

class InMemoryDb implements Queryable {
  public users: UserRow[] = [];
  public otps: OtpRow[] = [];
  public refreshTokens: RefreshRow[] = [];
  public subscriptions = new Map<string, SubscriptionRow>();
  public webhookEvents = new Set<string>();

  async query<T extends QueryResultRow = any>(
    text: string,
    values: unknown[] = []
  ): Promise<QueryResult<T>> {
    const sql = text.replace(/\s+/g, ' ').trim();
    const result = (rows: any[]): QueryResult<T> => ({
      rows,
      command: 'SELECT',
      rowCount: rows.length,
      oid: 0,
      fields: [],
    });

    // Rate limit check on auth_otp_codes
    if (sql.includes('COUNT(*) FILTER (WHERE email_normalized = $1)')) {
      const [email, ipHash, windowMin] = values as [string, string, number];
      const cutoff = Date.now() - windowMin * 60 * 1000;
      const recent = this.otps.filter((o) => o.created_at.getTime() > cutoff);
      const emailCount = recent.filter((o) => o.email_normalized === email).length;
      const ipCount = recent.filter((o) => o.ip_hash === ipHash).length;
      return result([{ email_count: String(emailCount), ip_count: String(ipCount) }]);
    }

    // Invalidate old OTPs
    if (sql.startsWith('UPDATE auth_otp_codes SET consumed_at = NOW() WHERE email_normalized = $1')) {
      const [email] = values as [string];
      for (const o of this.otps) {
        if (o.email_normalized === email && o.consumed_at === null) {
          o.consumed_at = new Date();
        }
      }
      return result([]);
    }

    // Insert OTP
    if (sql.startsWith('INSERT INTO auth_otp_codes')) {
      const [email, codeHash, ttlMin, ipHash] = values as [string, string, number, string];
      const now = new Date();
      this.otps.push({
        id: crypto.randomUUID(),
        email_normalized: email,
        code_hash: codeHash,
        attempts: 0,
        expires_at: new Date(now.getTime() + ttlMin * 60 * 1000),
        consumed_at: null,
        ip_hash: ipHash,
        created_at: now,
      });
      return result([]);
    }

    // Select latest active OTP
    if (sql.startsWith('SELECT id, code_hash, attempts, expires_at FROM auth_otp_codes')) {
      const [email] = values as [string];
      const now = Date.now();
      const matching = this.otps
        .filter((o) => o.email_normalized === email && o.consumed_at === null && o.expires_at.getTime() > now)
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime());
      return result(matching.slice(0, 1));
    }

    // Atomic OTP attempt increment (M-006)
    if (
      sql.startsWith(
        'UPDATE auth_otp_codes SET attempts = attempts + 1 WHERE id = $1 AND attempts < $2'
      )
    ) {
      const [id, maxAttempts] = values as [string, number];
      const row = this.otps.find(
        (o) => o.id === id && o.consumed_at === null && o.attempts < maxAttempts
      );
      if (!row) return result([]);
      row.attempts += 1;
      return result([{ attempts: row.attempts }]);
    }

    // Increment OTP attempts + consume (legacy fallback)
    if (sql.startsWith('UPDATE auth_otp_codes SET attempts = attempts + 1, consumed_at = NOW()')) {
      const [id] = values as [string];
      const row = this.otps.find((o) => o.id === id);
      if (row) {
        row.attempts += 1;
        row.consumed_at = new Date();
      }
      return result([]);
    }

    // Increment OTP attempts (legacy fallback)
    if (sql.startsWith('UPDATE auth_otp_codes SET attempts = attempts + 1 WHERE id = $1')) {
      const [id] = values as [string];
      const row = this.otps.find((o) => o.id === id);
      if (row) row.attempts += 1;
      return result([]);
    }

    // Consume OTP atomically
    if (sql.startsWith('UPDATE auth_otp_codes SET consumed_at = NOW() WHERE id = $1')) {
      const [id] = values as [string];
      const row = this.otps.find((o) => o.id === id && o.consumed_at === null);
      if (!row) return result([]);
      row.consumed_at = new Date();
      return result([{ id: row.id }]);
    }

    // Cleanup expired/consumed OTPs
    if (sql.startsWith('DELETE FROM auth_otp_codes WHERE (consumed_at IS NOT NULL')) {
      const [olderThanHours] = values as [number];
      const cutoff = Date.now() - olderThanHours * 60 * 60 * 1000;
      const deletedIds: Array<{ id: string }> = [];
      this.otps = this.otps.filter((o) => {
        const isExpiredOrConsumed =
          (o.consumed_at !== null && o.consumed_at.getTime() <= cutoff) ||
          o.expires_at.getTime() <= cutoff;
        if (isExpiredOrConsumed) {
          deletedIds.push({ id: o.id });
          return false;
        }
        return true;
      });
      return result(deletedIds);
    }

    // Upsert auth_users with locale
    if (sql.startsWith('INSERT INTO auth_users (email_normalized, locale)')) {
      const [email, locale] = values as [string, 'de' | 'en'];
      const existing = this.users.find((u) => u.email_normalized === email);
      if (existing) {
        existing.locale = locale;
      } else {
        this.users.push({
          id: crypto.randomUUID(),
          email_normalized: email,
          stripe_customer_id: null,
          locale,
        });
      }
      return result([]);
    }

    // Upsert auth_users (legacy)
    if (sql.startsWith('INSERT INTO auth_users (email_normalized)')) {
      const [email] = values as [string];
      if (!this.users.some((u) => u.email_normalized === email)) {
        this.users.push({
          id: crypto.randomUUID(),
          email_normalized: email,
          stripe_customer_id: null,
          locale: 'de',
        });
      }
      return result([]);
    }

    // Update user locale
    if (sql.startsWith('UPDATE auth_users SET locale = $2')) {
      const [email, locale] = values as [string, 'de' | 'en'];
      const existing = this.users.find((u) => u.email_normalized === email);
      if (existing) {
        existing.locale = locale;
      }
      return result([]);
    }

    if (
      sql === 'SELECT id FROM auth_users WHERE email_normalized = $1' ||
      sql === 'SELECT id FROM auth_users WHERE email_normalized = $1 LIMIT 1'
    ) {
      const [email] = values as [string];
      const user = this.users.find((u) => u.email_normalized === email);
      return result(user ? [{ id: user.id }] : []);
    }

    if (sql.startsWith('SELECT id, email_normalized FROM auth_users WHERE backup_email_normalized = $1')) {
      return result([]);
    }

    if (sql === 'SELECT id, email_normalized, stripe_customer_id FROM auth_users WHERE id = $1') {
      const [id] = values as [string];
      const user = this.users.find((u) => u.id === id);
      return result(user ? [user] : []);
    }

    if (sql === 'SELECT stripe_customer_id FROM auth_users WHERE id = $1') {
      const [id] = values as [string];
      const user = this.users.find((u) => u.id === id);
      return result(user ? [{ stripe_customer_id: user.stripe_customer_id }] : []);
    }

    if (sql === 'SELECT id FROM auth_users WHERE stripe_customer_id = $1') {
      const [customerId] = values as [string];
      const user = this.users.find((u) => u.stripe_customer_id === customerId);
      return result(user ? [{ id: user.id }] : []);
    }

    if (sql.startsWith('UPDATE auth_users SET stripe_customer_id = COALESCE')) {
      const [customerId, id] = values as [string, string];
      const user = this.users.find((u) => u.id === id);
      if (user && !user.stripe_customer_id) user.stripe_customer_id = customerId;
      return result([]);
    }

    if (sql.startsWith('UPDATE auth_users SET stripe_customer_id = $1')) {
      const [customerId, id] = values as [string, string];
      const user = this.users.find((u) => u.id === id);
      if (user) user.stripe_customer_id = customerId;
      return result([]);
    }

    // Refresh tokens
    if (sql.startsWith('INSERT INTO auth_refresh_tokens')) {
      const [userId, familyId, tokenHash, ttlDays] = values as [string, string, string, number];
      const now = new Date();
      this.refreshTokens.push({
        id: crypto.randomUUID(),
        user_id: userId,
        family_id: familyId,
        token_hash: tokenHash,
        expires_at: new Date(now.getTime() + ttlDays * 24 * 60 * 60 * 1000),
        rotated_at: null,
        revoked_at: null,
        created_at: now,
      });
      return result([]);
    }

    if (sql.startsWith('SELECT id, user_id, family_id, expires_at, rotated_at, revoked_at FROM auth_refresh_tokens')) {
      const [tokenHash] = values as [string];
      const row = this.refreshTokens.find((t) => t.token_hash === tokenHash);
      return result(row ? [row] : []);
    }

    if (sql.startsWith('UPDATE auth_refresh_tokens SET revoked_at = NOW() WHERE family_id = $1')) {
      const [familyId] = values as [string];
      for (const t of this.refreshTokens) {
        if (t.family_id === familyId && t.revoked_at === null) {
          t.revoked_at = new Date();
        }
      }
      return result([]);
    }

    if (sql.startsWith('UPDATE auth_refresh_tokens SET rotated_at = NOW() WHERE id = $1')) {
      const [id] = values as [string];
      const row = this.refreshTokens.find((t) => t.id === id && t.rotated_at === null && t.revoked_at === null);
      if (!row) return result([]);
      row.rotated_at = new Date();
      return result([{ id: row.id }]);
    }

    if (sql.startsWith('UPDATE auth_refresh_tokens SET revoked_at = NOW() WHERE token_hash = $1')) {
      const [tokenHash] = values as [string];
      const row = this.refreshTokens.find((t) => t.token_hash === tokenHash && t.revoked_at === null);
      if (row) row.revoked_at = new Date();
      return result([]);
    }

    // Subscriptions
    if (sql.startsWith('SELECT plan, status, current_period_end, cancel_at_period_end FROM billing_subscriptions')) {
      const [userId] = values as [string];
      const sub = this.subscriptions.get(userId);
      return result(sub ? [sub] : []);
    }

    if (sql.startsWith('INSERT INTO billing_subscriptions')) {
      const [userId, stripeSubId, plan, status, periodEnd, cancelAtPeriodEnd] = values as [
        string,
        string | null,
        PlanTier,
        SubscriptionStatus,
        Date | null,
        boolean,
      ];
      const existing = this.subscriptions.get(userId);
      this.subscriptions.set(userId, {
        user_id: userId,
        stripe_subscription_id: stripeSubId ?? existing?.stripe_subscription_id ?? null,
        plan,
        status,
        current_period_end: periodEnd,
        cancel_at_period_end: cancelAtPeriodEnd,
      });
      return result([]);
    }

    if (sql.startsWith("UPDATE billing_subscriptions SET status = 'past_due'")) {
      const [userId] = values as [string];
      const existing = this.subscriptions.get(userId);
      if (existing) existing.status = 'past_due';
      return result([]);
    }

    // Webhook idempotency
    if (sql.startsWith('INSERT INTO stripe_webhook_events')) {
      const [eventId] = values as [string];
      if (this.webhookEvents.has(eventId)) {
        return result([]);
      }
      this.webhookEvents.add(eventId);
      return result([{ event_id: eventId }]);
    }

    if (sql.startsWith('DELETE FROM stripe_webhook_events')) {
      const [eventId] = values as [string];
      this.webhookEvents.delete(eventId);
      return result([]);
    }

    throw new Error(`Unhandled SQL in InMemoryDb: ${sql}`);
  }
}

describe('Headless StarArc Auth & Billing API (/v1/*)', () => {
  let app: express.Express;
  let db: InMemoryDb;
  let sentEmails: Array<{ email: string; code: string; locale: string }>;
  let planJwtService: PlanJwtService;
  let mockStripe: any;

  beforeEach(() => {
    db = new InMemoryDb();
    sentEmails = [];

    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    planJwtService = new PlanJwtService({
      privateKeyPem: privateKey.export({ type: 'sec1', format: 'pem' }).toString(),
      kid: 'stararc-2026-v1',
    });

    const authService = new HeadlessAuthService({
      db,
      emailService: {
        sendOtpCode: async (email, code, locale = 'de') => {
          sentEmails.push({ email, code, locale });
        },
      },
      planJwtService,
      otpPepper: 'test-otp-pepper',
    });

    mockStripe = {
      customers: {
        create: jest.fn(async ({ email }: { email: string }) => ({
          id: 'cus_test_123',
          email,
        })),
      },
      checkout: {
        sessions: {
          create: jest.fn(async (params: any) => ({
            id: 'cs_test_checkout_1',
            url: 'https://checkout.stripe.com/c/pay/cs_test_checkout_1',
            metadata: params.metadata,
          })),
          retrieve: jest.fn(),
        },
      },
      billingPortal: {
        sessions: {
          create: jest.fn(async () => ({
            url: 'https://billing.stripe.com/p/session/bps_test_1',
          })),
        },
      },
      subscriptions: {
        retrieve: jest.fn(),
      },
      webhooks: {
        constructEvent: jest.fn((rawBody: Buffer, sig: string) => {
          if (sig !== 'valid_sig') {
            throw new Error('Invalid signature');
          }
          return JSON.parse(rawBody.toString('utf8'));
        }),
      },
    };

    const billingService = new HeadlessBillingService({
      db,
      stripeClient: mockStripe as unknown as Stripe,
      authService,
      webhookSecret: 'whsec_test',
    });

    app = createApp({ authService, billingService, planJwtService });
  });

  async function requestOtpAndVerify(email: string, mode: 'login' | 'upgrade' = 'upgrade') {
    const reqRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/otp/request',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, locale: 'de', mode }),
    });
    expect(reqRes.status).toBe(200);
    const code = sentEmails[sentEmails.length - 1]!.code;

    const verifyRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/otp/verify',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, code, mode }),
    });
    expect(verifyRes.status).toBe(200);
    return verifyRes.json<{
      planToken: string;
      refreshToken: string;
      plan: PlanTier;
      status: SubscriptionStatus;
    }>();
  }

  it('serves GET /v1/health and enforces Spaceship CORS', async () => {
    const res = await injectRequest(app, {
      method: 'GET',
      path: '/v1/health',
      headers: { Origin: 'https://spaceship.stararc.one' },
    });
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('https://spaceship.stararc.one');
    expect(res.json()).toEqual({ status: 'ok', service: 'stararc-auth-billing' });

    const badCors = await injectRequest(app, {
      method: 'GET',
      path: '/v1/health',
      headers: { Origin: 'https://evil.example.com' },
    });
    expect(badCors.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('returns uniform 200 in login mode for unknown emails (anti-enumeration) while blocking account creation on verify', async () => {
    // Default mode is 'login' -> unknown email returns uniform 200 and sends NO email (M-006)
    const loginReq = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/otp/request',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'unknown@example.com' }),
    });
    expect(loginReq.status).toBe(200);
    expect(loginReq.json()).toEqual({ ok: true, resendAfterSeconds: 60 });
    expect(sentEmails).toHaveLength(0);

    // Request OTP in upgrade mode, then attempt verify in login mode -> double guard blocks user creation
    const upgradeReq = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/otp/request',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'unknown@example.com', mode: 'upgrade' }),
    });
    expect(upgradeReq.status).toBe(200);
    expect(sentEmails).toHaveLength(1);

    const loginVerify = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/otp/verify',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'unknown@example.com', code: sentEmails[0]!.code, mode: 'login' }),
    });
    expect(loginVerify.status).toBe(404);
    expect(loginVerify.json<{ code: string }>().code).toBe('account_not_found');
    expect(db.users).toHaveLength(0);

    // Create account via upgrade mode, then login mode works normally
    await requestOtpAndVerify('existing@example.com', 'upgrade');
    const existingLogin = await requestOtpAndVerify('existing@example.com', 'login');
    expect(existingLogin.plan).toBe('free');
  });

  it('enforces OTP rate limits neutrally, 5-attempt lockout, and single-use consumption', async () => {
    // 3 OTP requests send emails; 4th returns neutral 200 without sending email
    for (let i = 0; i < 4; i++) {
      const res = await injectRequest(app, {
        method: 'POST',
        path: '/v1/auth/otp/request',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: '  Alice@Example.com ', mode: 'upgrade' }),
      });
      expect(res.status).toBe(200);
      expect(res.json()).toEqual({ ok: true, resendAfterSeconds: 60 });
    }
    expect(sentEmails).toHaveLength(3);
    expect(sentEmails[0]!.email).toBe('alice@example.com');

    const latestCode = sentEmails[2]!.code;
    const wrongCode = latestCode === '000000' ? '111111' : '000000';

    // 5 failed attempts invalidate the code
    for (let i = 0; i < 5; i++) {
      const res = await injectRequest(app, {
        method: 'POST',
        path: '/v1/auth/otp/verify',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'alice@example.com', code: wrongCode, mode: 'upgrade' }),
      });
      expect(res.status).toBe(401);
    }

    // Even the real code is now rejected because max attempts were reached
    const lockedRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/otp/verify',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.com', code: latestCode, mode: 'upgrade' }),
    });
    expect(lockedRes.status).toBe(401);
  });

  it('rotates refresh tokens and revokes the entire family on reuse detection', async () => {
    const auth1 = await requestOtpAndVerify('bob@example.com');
    expect(auth1.plan).toBe('free');

    // First refresh rotates token
    const r1 = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/refresh',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: auth1.refreshToken }),
    });
    expect(r1.status).toBe(200);
    const auth2 = r1.json<{ refreshToken: string; planToken: string }>();
    expect(auth2.refreshToken).not.toBe(auth1.refreshToken);

    // Reusing old token auth1.refreshToken triggers reuse detection
    const reuseRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/refresh',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: auth1.refreshToken }),
    });
    expect(reuseRes.status).toBe(401);
    expect(reuseRes.json<{ code: string }>().code).toBe('REFRESH_TOKEN_REUSE');

    // Because the whole family was revoked, auth2.refreshToken is ALSO rejected!
    const afterRevokeRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/refresh',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: auth2.refreshToken }),
    });
    expect(afterRevokeRes.status).toBe(401);
  });

  it('revokes refresh token on POST /v1/auth/logout', async () => {
    const auth = await requestOtpAndVerify('carol@example.com');

    const logoutRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/logout',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: auth.refreshToken }),
    });
    expect(logoutRes.status).toBe(200);

    const refreshRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/refresh',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: auth.refreshToken }),
    });
    expect(refreshRes.status).toBe(401);
  });

  it('handles checkout creation (with open-redirect protection), idempotent confirm, and billing portal', async () => {
    const auth = await requestOtpAndVerify('dave@example.com');
    const decoded = planJwtService.verifyPlanToken(auth.planToken);

    // Reject open redirect URL
    const badRedirect = await injectRequest(app, {
      method: 'POST',
      path: '/v1/billing/checkout',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.planToken}`,
      },
      body: JSON.stringify({
        plan: 'nova',
        successUrl: 'https://evil.com/steal',
        cancelUrl: 'https://spaceship.stararc.one/?checkout=canceled',
      }),
    });
    expect(badRedirect.status).toBe(400);

    // Valid checkout creation
    const checkoutRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/billing/checkout',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.planToken}`,
      },
      body: JSON.stringify({
        plan: 'nova',
        successUrl: 'https://spaceship.stararc.one/?checkout=success',
        cancelUrl: 'https://spaceship.stararc.one/?checkout=canceled',
      }),
    });
    expect(checkoutRes.status).toBe(200);
    expect(checkoutRes.json()).toEqual({
      checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_checkout_1',
      sessionId: 'cs_test_checkout_1',
    });
    expect(mockStripe.checkout.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        success_url: 'https://spaceship.stararc.one/?checkout=success&session_id={CHECKOUT_SESSION_ID}',
        metadata: { stararc_user_id: decoded.sub, plan: 'nova' },
      })
    );

    // Confirm checkout session immediately unlocks Nova without waiting for webhook
    const periodEnd = Math.floor(Date.now() / 1000) + 365 * 86400;
    mockStripe.checkout.sessions.retrieve.mockResolvedValueOnce({
      id: 'cs_test_checkout_1',
      status: 'complete',
      payment_status: 'paid',
      customer: 'cus_test_123',
      metadata: { stararc_user_id: decoded.sub, plan: 'nova' },
      subscription: {
        id: 'sub_test_1',
        status: 'active',
        current_period_end: periodEnd,
        cancel_at_period_end: false,
        metadata: { stararc_user_id: decoded.sub, plan: 'nova' },
        items: { data: [{ price: { id: 'price_1SjH6VD1Ykg9qG9I1rm5STKQ' } }] },
      },
    });

    const confirmRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/billing/checkout/confirm',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.planToken}`,
      },
      body: JSON.stringify({ sessionId: 'cs_test_checkout_1' }),
    });
    expect(confirmRes.status).toBe(200);
    const confirmed = confirmRes.json<{ planToken: string; plan: PlanTier }>();
    expect(confirmed.plan).toBe('nova');
    expect(planJwtService.verifyPlanToken(confirmed.planToken).plan).toBe('nova');

    // Billing portal
    const portalRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/billing/portal',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${confirmed.planToken}`,
      },
      body: JSON.stringify({ returnUrl: 'https://spaceship.stararc.one/' }),
    });
    expect(portalRes.status).toBe(200);
    expect(portalRes.json()).toEqual({
      portalUrl: 'https://billing.stripe.com/p/session/bps_test_1',
    });
  });

  it('processes Stripe webhooks idempotently and syncs subscription lifecycle', async () => {
    const auth = await requestOtpAndVerify('eve@example.com');
    const userId = planJwtService.verifyPlanToken(auth.planToken).sub;

    const upgradeEvent = {
      id: 'evt_upgrade_1',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_eve_1',
          customer: 'cus_eve_1',
          status: 'active',
          current_period_end: Math.floor(Date.now() / 1000) + 365 * 86400,
          cancel_at_period_end: false,
          metadata: { stararc_user_id: userId, plan: 'galaxy' },
          items: { data: [{ price: { id: 'price_1SjHEeD1Ykg9qG9IPRUpYYfO' } }] },
        },
      },
    };

    // Invalid signature rejected
    const badSig = await injectRequest(app, {
      method: 'POST',
      path: '/v1/webhooks/stripe',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': 'bad_sig' },
      body: JSON.stringify(upgradeEvent),
    });
    expect(badSig.status).toBe(400);

    // Valid webhook activates Galaxy
    const okRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/webhooks/stripe',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': 'valid_sig' },
      body: JSON.stringify(upgradeEvent),
    });
    expect(okRes.status).toBe(200);
    expect(db.subscriptions.get(userId)?.plan).toBe('galaxy');

    // Duplicate webhook is ignored idempotently
    const dupRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/webhooks/stripe',
      headers: { 'Content-Type': 'application/json', 'stripe-signature': 'valid_sig' },
      body: JSON.stringify(upgradeEvent),
    });
    expect(dupRes.status).toBe(200);
    expect(dupRes.json()).toEqual({
      received: true,
      duplicate: true,
      eventType: 'customer.subscription.updated',
    });

    // Refresh now returns Galaxy in freshly signed ES256 planToken
    const refreshRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/refresh',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: auth.refreshToken }),
    });
    expect(refreshRes.status).toBe(200);
    const refreshed = refreshRes.json<{ plan: PlanTier; planToken: string }>();
    expect(refreshed.plan).toBe('galaxy');
    expect(planJwtService.verifyPlanToken(refreshed.planToken).plan).toBe('galaxy');
  });

  it('fails fast in production if OTP_PEPPER is missing or shorter than 32 characters (M-006)', () => {
    const prevEnv = process.env.NODE_ENV;
    const prevPepper = process.env.OTP_PEPPER;
    process.env.NODE_ENV = 'production';
    delete process.env.OTP_PEPPER;

    try {
      expect(
        () =>
          new HeadlessAuthService({
            db,
            planJwtService,
            emailService: { sendOtpCode: async () => undefined },
          })
      ).toThrow(/OTP_PEPPER/);

      process.env.OTP_PEPPER = 'short-pepper-31-chars-012345678';
      expect(
        () =>
          new HeadlessAuthService({
            db,
            planJwtService,
            emailService: { sendOtpCode: async () => undefined },
          })
      ).toThrow(/OTP_PEPPER/);

      process.env.OTP_PEPPER = 'a-very-strong-production-otp-pepper-at-least-32-chars!';
      expect(
        () =>
          new HeadlessAuthService({
            db,
            planJwtService,
            emailService: { sendOtpCode: async () => undefined },
          })
      ).not.toThrow();
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevPepper === undefined) {
        delete process.env.OTP_PEPPER;
      } else {
        process.env.OTP_PEPPER = prevPepper;
      }
    }
  });

  it('enforces atomic attempt cap under concurrent verifyOtp bursts and purges expired/consumed OTPs (M-006)', async () => {
    const authService = new HeadlessAuthService({
      db,
      emailService: {
        sendOtpCode: async (email, code, locale = 'de') => {
          sentEmails.push({ email, code, locale });
        },
      },
      planJwtService,
      otpPepper: 'test-otp-pepper',
    });

    await authService.requestOtp('burst@example.com', 'en', '10.0.0.1', 'upgrade');
    const realCode = sentEmails[sentEmails.length - 1]!.code;
    const wrongCode = realCode === '000000' ? '111111' : '000000';

    // Fire 10 parallel wrong attempts — DB attempts counter must stop strictly at 5
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        authService.verifyOtp('burst@example.com', wrongCode, 'upgrade')
      )
    );
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    expect(db.otps[0]!.attempts).toBe(5);

    // Even the correct code is now rejected
    await expect(
      authService.verifyOtp('burst@example.com', realCode, 'upgrade')
    ).rejects.toMatchObject({ statusCode: 401, code: 'INVALID_OTP' });

    // Create a fresh unconsumed OTP and verify cleanupExpiredOtpCodes deletes old ones only
    await authService.requestOtp('fresh@example.com', 'de', '10.0.0.2', 'upgrade');
    // Age the consumed burst OTP beyond 24h
    db.otps[0]!.consumed_at = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const purged = await authService.cleanupExpiredOtpCodes(24);
    expect(purged).toBe(1);
    expect(db.otps).toHaveLength(1);
    expect(db.otps[0]!.email_normalized).toBe('fresh@example.com');
  });

  it('enforces dedicated rate limit on POST /v1/auth/otp/verify (M-006)', async () => {
    const authService = new HeadlessAuthService({
      db,
      emailService: {
        sendOtpCode: async (email, code, locale = 'de') => {
          sentEmails.push({ email, code, locale });
        },
      },
      planJwtService,
      otpPepper: 'test-otp-pepper',
    });

    const limitedApp = createApp({
      authService,
      planJwtService,
      otpVerifyRateLimitWindowMs: 60_000,
      otpVerifyRateLimitMax: 2,
    });

    for (let i = 0; i < 2; i++) {
      const res = await injectRequest(limitedApp, {
        method: 'POST',
        path: '/v1/auth/otp/verify',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'ratelimit@example.com', code: '123456', mode: 'login' }),
      });
      expect(res.status).toBe(401);
    }

    const blocked = await injectRequest(limitedApp, {
      method: 'POST',
      path: '/v1/auth/otp/verify',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ratelimit@example.com', code: '123456', mode: 'login' }),
    });
    expect(blocked.status).toBe(429);
    expect(blocked.json<{ code: string }>().code).toBe('OTP_VERIFY_RATE_LIMITED');
  });

  it('never logs plaintext 6-digit OTP code to stdout in EmailService.sendOtpCode (M-006)', async () => {
    const { EmailService } = await import('../services/emailService');
    const prevEnv = process.env.NODE_ENV;
    const prevTransport = process.env.EMAIL_TRANSPORT;
    const prevDevLogOtp = process.env.DEV_LOG_OTP_CODE;
    process.env.NODE_ENV = 'development';
    process.env.EMAIL_TRANSPORT = 'console';
    delete process.env.DEV_LOG_OTP_CODE;

    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const svc = new EmailService();
      await svc.sendOtpCode('privacy@example.com', '654321', 'de');
      const allLogs = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(allLogs).not.toContain('654321');
      expect(allLogs).not.toContain('654 321');
    } finally {
      logSpy.mockRestore();
      process.env.NODE_ENV = prevEnv;
      if (prevTransport === undefined) {
        delete process.env.EMAIL_TRANSPORT;
      } else {
        process.env.EMAIL_TRANSPORT = prevTransport;
      }
      if (prevDevLogOtp === undefined) {
        delete process.env.DEV_LOG_OTP_CODE;
      } else {
        process.env.DEV_LOG_OTP_CODE = prevDevLogOtp;
      }
    }
  });

  it('logs 6-digit OTP code only in development when DEV_LOG_OTP_CODE=true, never in production', async () => {
    const { EmailService } = await import('../services/emailService');
    const prevEnv = process.env.NODE_ENV;
    const prevTransport = process.env.EMAIL_TRANSPORT;
    const prevDevLogOtp = process.env.DEV_LOG_OTP_CODE;

    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      // 1. Development + explicit opt-in -> prints code in terminal
      process.env.NODE_ENV = 'development';
      process.env.EMAIL_TRANSPORT = 'console';
      process.env.DEV_LOG_OTP_CODE = 'true';
      const devSvc = new EmailService();
      await devSvc.sendOtpCode('dev@example.com', '246810', 'de');
      const devLogs = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(devLogs).toContain('246 810');
      expect(devLogs).toContain('dev@example.com');

      // 2. Production + flag accidentally set -> must NEVER print code
      logSpy.mockClear();
      process.env.NODE_ENV = 'test';
      const prodGuardSvc = new EmailService();
      process.env.NODE_ENV = 'production';
      process.env.DEV_LOG_OTP_CODE = 'true';
      await prodGuardSvc.sendOtpCode('prod@example.com', '987654', 'de');
      const prodLogs = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(prodLogs).not.toContain('987654');
      expect(prodLogs).not.toContain('987 654');
    } finally {
      logSpy.mockRestore();
      process.env.NODE_ENV = prevEnv;
      if (prevTransport === undefined) {
        delete process.env.EMAIL_TRANSPORT;
      } else {
        process.env.EMAIL_TRANSPORT = prevTransport;
      }
      if (prevDevLogOtp === undefined) {
        delete process.env.DEV_LOG_OTP_CODE;
      } else {
        process.env.DEV_LOG_OTP_CODE = prevDevLogOtp;
      }
    }
  });

  it('persists user locale during OTP request/account creation (M-012)', async () => {
    const reqRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/otp/request',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'english-user@example.com', locale: 'en', mode: 'upgrade' }),
    });
    expect(reqRes.status).toBe(200);
    const code = sentEmails[sentEmails.length - 1]!.code;

    const verifyRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/otp/verify',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'english-user@example.com', code, mode: 'upgrade' }),
    });
    expect(verifyRes.status).toBe(200);
    const user = db.users.find((u) => u.email_normalized === 'english-user@example.com');
    expect(user?.locale).toBe('en');

    // Subsequent login request with German locale updates persisted locale
    await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/otp/request',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'english-user@example.com', locale: 'de', mode: 'login' }),
    });
    expect(user?.locale).toBe('de');
  });

  it('issues, rotates, and clears HttpOnly stararc_refresh cookie and restricts credentialed CORS to /v1/auth (M-005)', async () => {
    // CORS: /v1/auth allows credentials: true for allowlisted origin, denies evil origin
    const authPreflight = await injectRequest(app, {
      method: 'OPTIONS',
      path: '/v1/auth/refresh',
      headers: {
        Origin: 'https://app.stararc.one',
        'Access-Control-Request-Method': 'POST',
      },
    });
    expect(authPreflight.status).toBe(204);
    expect(authPreflight.headers['access-control-allow-origin']).toBe('https://app.stararc.one');
    expect(authPreflight.headers['access-control-allow-credentials']).toBe('true');

    const evilPreflight = await injectRequest(app, {
      method: 'OPTIONS',
      path: '/v1/auth/refresh',
      headers: {
        Origin: 'https://evil.example.com',
        'Access-Control-Request-Method': 'POST',
      },
    });
    expect(evilPreflight.headers['access-control-allow-origin']).toBeUndefined();
    expect(evilPreflight.headers['access-control-allow-credentials']).toBeUndefined();

    // Non-auth endpoints keep credentials: false
    for (const path of ['/v1/health', '/v1/billing/status', '/api/vault/meta', '/api/market/fx']) {
      const nonAuthPreflight = await injectRequest(app, {
        method: 'OPTIONS',
        path,
        headers: {
          Origin: 'https://app.stararc.one',
          'Access-Control-Request-Method': 'GET',
        },
      });
      expect(nonAuthPreflight.headers['access-control-allow-origin']).toBe('https://app.stararc.one');
      expect(nonAuthPreflight.headers['access-control-allow-credentials']).toBeUndefined();
    }

    // 1. Verify OTP sets stararc_refresh HttpOnly cookie and hasRefreshCookie: true
    await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/otp/request',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'cookie@example.com', locale: 'en', mode: 'upgrade' }),
    });
    const code = sentEmails[sentEmails.length - 1]!.code;

    const verifyRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/otp/verify',
      headers: { 'Content-Type': 'application/json', Origin: 'https://app.stararc.one' },
      body: JSON.stringify({ email: 'cookie@example.com', code, mode: 'upgrade' }),
    });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.headers['access-control-allow-credentials']).toBe('true');
    const verifyBody = verifyRes.json<{ hasRefreshCookie: boolean; refreshToken: string }>();
    expect(verifyBody.hasRefreshCookie).toBe(true);

    const setCookie1 = verifyRes.headers['set-cookie'] ?? '';
    expect(setCookie1).toContain(`stararc_refresh=${encodeURIComponent(verifyBody.refreshToken)}`);
    expect(setCookie1).toContain('HttpOnly');
    expect(setCookie1).toContain('SameSite=Strict');
    expect(setCookie1).toContain('Path=/v1/auth');
    expect(setCookie1).toContain('Max-Age=7776000');

    // 2. Refresh using ONLY the Cookie header (no refreshToken in body)
    const refreshRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/refresh',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `other=1; stararc_refresh=${verifyBody.refreshToken}`,
      },
      body: JSON.stringify({}),
    });
    expect(refreshRes.status).toBe(200);
    const refreshBody = refreshRes.json<{ hasRefreshCookie: boolean; refreshToken: string }>();
    expect(refreshBody.hasRefreshCookie).toBe(true);
    expect(refreshBody.refreshToken).not.toBe(verifyBody.refreshToken);
    const setCookie2 = refreshRes.headers['set-cookie'] ?? '';
    expect(setCookie2).toContain(`stararc_refresh=${encodeURIComponent(refreshBody.refreshToken)}`);
    expect(setCookie2).toContain('HttpOnly');
    expect(setCookie2).toContain('SameSite=Strict');
    expect(setCookie2).toContain('Path=/v1/auth');

    // 3. Logout using ONLY the Cookie header revokes token and clears cookie
    const logoutRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/logout',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `stararc_refresh=${refreshBody.refreshToken}`,
      },
      body: JSON.stringify({}),
    });
    expect(logoutRes.status).toBe(200);
    const clearCookie = logoutRes.headers['set-cookie'] ?? '';
    expect(clearCookie).toContain('stararc_refresh=;');
    expect(clearCookie).toContain('Path=/v1/auth');
    expect(clearCookie).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT');

    // Old cookie is now revoked
    const revokedRefresh = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/refresh',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `stararc_refresh=${refreshBody.refreshToken}`,
      },
      body: JSON.stringify({}),
    });
    expect(revokedRefresh.status).toBe(401);

    // 4. In NODE_ENV=production, Set-Cookie includes Secure flag
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await injectRequest(app, {
        method: 'POST',
        path: '/v1/auth/otp/request',
        headers: {
          'Content-Type': 'application/json',
          Host: 'api.stararc.one',
          'X-Forwarded-Proto': 'https',
        },
        body: JSON.stringify({ email: 'prod-cookie@example.com', mode: 'upgrade' }),
      });
      const prodCode = sentEmails[sentEmails.length - 1]!.code;
      const prodVerify = await injectRequest(app, {
        method: 'POST',
        path: '/v1/auth/otp/verify',
        headers: {
          'Content-Type': 'application/json',
          Host: 'api.stararc.one',
          'X-Forwarded-Proto': 'https',
        },
        body: JSON.stringify({ email: 'prod-cookie@example.com', code: prodCode, mode: 'upgrade' }),
      });
      expect(prodVerify.status).toBe(200);
      expect(prodVerify.headers['set-cookie']).toContain('Secure');
      expect(prodVerify.headers['set-cookie']).toContain('HttpOnly');
      expect(prodVerify.headers['set-cookie']).toContain('SameSite=Strict');
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });
});
