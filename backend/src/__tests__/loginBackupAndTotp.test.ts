import crypto from 'crypto';
import express from 'express';
import { IncomingMessage, ServerResponse } from 'http';
import { Duplex } from 'stream';
import { QueryResult, QueryResultRow } from 'pg';
import speakeasy from 'speakeasy';
import { createApp } from '../app';
import { HeadlessAuthService, Queryable } from '../services/headlessAuthService';
import { PlanJwtService } from '../services/planJwtService';
import {
  computeTotpCodeForStep,
  decryptTotpSecret,
  encryptTotpSecret,
  generateTotpSecret,
  getCurrentTotpStep,
  verifyTotpCode,
} from '../utils/totpCrypto';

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

interface SecurityUserRow {
  id: string;
  email_normalized: string;
  backup_email_normalized: string | null;
  backup_email_verified_at: Date | null;
  stripe_customer_id: string | null;
  locale: 'de' | 'en';
}

interface LoginOtpRow {
  id: string;
  email_normalized: string;
  code_hash: string;
  attempts: number;
  expires_at: Date;
  consumed_at: Date | null;
  ip_hash: string;
  created_at: Date;
}

interface EmailVerificationRow {
  id: string;
  user_id: string;
  target_email_normalized: string;
  purpose: 'change_primary' | 'add_backup';
  code_hash: string;
  attempts: number;
  expires_at: Date;
  consumed_at: Date | null;
  ip_hash: string;
  created_at: Date;
}

interface TotpRow {
  user_id: string;
  secret_encrypted: string;
  enabled_at: Date | null;
  last_used_step: number;
  failed_attempts: number;
  locked_until: Date | null;
}

interface RecoverySessionRow {
  id: string;
  user_id: string;
  new_email_normalized: string;
  token_hash: string;
  otp_hash: string;
  attempts: number;
  expires_at: Date;
  used_at: Date | null;
  created_at: Date;
}

interface RefreshTokenRow {
  id: string;
  user_id: string;
  family_id: string;
  token_hash: string;
  expires_at: Date;
  rotated_at: Date | null;
  revoked_at: Date | null;
}

class SecurityInMemoryDb implements Queryable {
  public users: SecurityUserRow[] = [];
  public otps: LoginOtpRow[] = [];
  public emailVerifications: EmailVerificationRow[] = [];
  public totpRows = new Map<string, TotpRow>();
  public recoverySessions: RecoverySessionRow[] = [];
  public refreshTokens: RefreshTokenRow[] = [];

  async query<T extends QueryResultRow = any>(
    text: string,
    values: unknown[] = []
  ): Promise<QueryResult<T>> {
    const sql = text.replace(/\s+/g, ' ').trim();
    const res = (rows: any[]): QueryResult<T> => ({
      rows,
      command: 'SELECT',
      rowCount: rows.length,
      oid: 0,
      fields: [],
    });

    // Login OTP rate limit
    if (sql.includes('FROM auth_otp_codes') && sql.includes('COUNT(*) FILTER')) {
      const [email, ipHash, windowMin] = values as [string, string, number];
      const cutoff = Date.now() - windowMin * 60 * 1000;
      const recent = this.otps.filter((o) => o.created_at.getTime() > cutoff);
      return res([
        {
          email_count: String(recent.filter((o) => o.email_normalized === email).length),
          ip_count: String(recent.filter((o) => o.ip_hash === ipHash).length),
        },
      ]);
    }

    if (sql.startsWith('UPDATE auth_otp_codes SET consumed_at = NOW() WHERE email_normalized = $1')) {
      const [email] = values as [string];
      for (const o of this.otps) {
        if (o.email_normalized === email && !o.consumed_at) o.consumed_at = new Date();
      }
      return res([]);
    }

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
      return res([]);
    }

    if (sql.startsWith('SELECT id, code_hash, attempts, expires_at FROM auth_otp_codes')) {
      const [email] = values as [string];
      const now = Date.now();
      const match = this.otps
        .filter((o) => o.email_normalized === email && !o.consumed_at && o.expires_at.getTime() > now)
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime());
      return res(match.slice(0, 1));
    }

    if (sql.startsWith('UPDATE auth_otp_codes SET attempts = attempts + 1 WHERE id = $1')) {
      const [id, maxAttempts] = values as [string, number];
      const row = this.otps.find((o) => o.id === id && !o.consumed_at && o.attempts < maxAttempts);
      if (!row) return res([]);
      row.attempts += 1;
      return res([{ attempts: row.attempts }]);
    }

    if (sql.startsWith('UPDATE auth_otp_codes SET consumed_at = NOW() WHERE id = $1')) {
      const [id] = values as [string];
      const row = this.otps.find((o) => o.id === id && !o.consumed_at);
      if (!row) return res([]);
      row.consumed_at = new Date();
      return res([{ id: row.id }]);
    }

    // auth_users lookups
    if (sql === 'SELECT id FROM auth_users WHERE email_normalized = $1 LIMIT 1') {
      const [email] = values as [string];
      const u = this.users.find((x) => x.email_normalized === email);
      return res(u ? [{ id: u.id }] : []);
    }

    if (sql.startsWith('SELECT id, email_normalized FROM auth_users WHERE backup_email_normalized = $1')) {
      const [email] = values as [string];
      const u = this.users.find(
        (x) => x.backup_email_normalized === email && x.backup_email_verified_at !== null
      );
      return res(u ? [{ id: u.id, email_normalized: u.email_normalized }] : []);
    }

    if (sql.startsWith('UPDATE auth_users SET locale = $2')) {
      const [email, locale] = values as [string, 'de' | 'en'];
      const u = this.users.find((x) => x.email_normalized === email);
      if (u) u.locale = locale;
      return res([]);
    }

    if (sql.includes('FROM auth_users u LEFT JOIN auth_user_totp t ON t.user_id = u.id WHERE u.id = $1')) {
      const [userId] = values as [string];
      const u = this.users.find((x) => x.id === userId);
      if (!u) return res([]);
      const totp = this.totpRows.get(userId);
      return res([
        {
          id: u.id,
          email_normalized: u.email_normalized,
          backup_email_normalized: u.backup_email_normalized,
          backup_email_verified_at: u.backup_email_verified_at,
          stripe_customer_id: u.stripe_customer_id,
          locale: u.locale,
          totp_enabled_at: totp?.enabled_at ?? null,
        },
      ]);
    }

    if (sql.includes('FROM auth_users u LEFT JOIN auth_user_totp t ON t.user_id = u.id WHERE u.email_normalized = $1')) {
      const [email] = values as [string];
      const u = this.users.find((x) => x.email_normalized === email);
      if (!u) return res([]);
      const totp = this.totpRows.get(u.id);
      return res([
        {
          user_id: u.id,
          email_normalized: u.email_normalized,
          locale: u.locale,
          secret_encrypted: totp?.secret_encrypted ?? null,
          enabled_at: totp?.enabled_at ?? null,
          last_used_step: totp?.last_used_step ?? null,
          failed_attempts: totp?.failed_attempts ?? null,
          locked_until: totp?.locked_until ?? null,
        },
      ]);
    }

    if (sql.includes('WHERE (email_normalized = $1 OR backup_email_normalized = $1)')) {
      const [email, excludeUserId] = values as [string, string | null];
      const hit = this.users.find(
        (u) =>
          (u.email_normalized === email || u.backup_email_normalized === email) &&
          (!excludeUserId || u.id !== excludeUserId)
      );
      return res(hit ? [{ id: hit.id }] : []);
    }

    if (sql.startsWith('UPDATE auth_users SET email_normalized = $2, backup_email_normalized = CASE WHEN $3')) {
      const [userId, newEmail, clearBackup] = values as [string, string, boolean];
      const u = this.users.find((x) => x.id === userId);
      if (u) {
        u.email_normalized = newEmail;
        if (clearBackup) {
          u.backup_email_normalized = null;
          u.backup_email_verified_at = null;
        }
      }
      return res([]);
    }

    if (sql.startsWith('UPDATE auth_users SET email_normalized = $2, backup_email_normalized = NULL')) {
      const [userId, newEmail] = values as [string, string];
      const u = this.users.find((x) => x.id === userId);
      if (u) {
        u.email_normalized = newEmail;
        u.backup_email_normalized = null;
        u.backup_email_verified_at = null;
      }
      return res([]);
    }

    if (sql.startsWith('UPDATE auth_users SET backup_email_normalized = $2')) {
      const [userId, backupEmail] = values as [string, string];
      const u = this.users.find((x) => x.id === userId);
      if (u) {
        u.backup_email_normalized = backupEmail;
        u.backup_email_verified_at = new Date();
      }
      return res([]);
    }

    if (sql.startsWith('UPDATE auth_users SET backup_email_normalized = NULL')) {
      const [userId] = values as [string];
      const u = this.users.find((x) => x.id === userId);
      if (u) {
        u.backup_email_normalized = null;
        u.backup_email_verified_at = null;
      }
      return res([]);
    }

    // auth_email_verifications
    if (sql.includes('FROM auth_email_verifications') && sql.includes('COUNT(*) FILTER')) {
      const [userId, purpose, ipHash, windowMin] = values as [string, string, string, number];
      const cutoff = Date.now() - windowMin * 60 * 1000;
      const recent = this.emailVerifications.filter((v) => v.created_at.getTime() > cutoff);
      return res([
        {
          user_count: String(
            recent.filter((v) => v.user_id === userId && v.purpose === purpose).length
          ),
          ip_count: String(recent.filter((v) => v.ip_hash === ipHash).length),
        },
      ]);
    }

    if (sql.startsWith('UPDATE auth_email_verifications SET consumed_at = NOW() WHERE user_id = $1')) {
      const [userId, purpose] = values as [string, string];
      for (const v of this.emailVerifications) {
        if (v.user_id === userId && v.purpose === purpose && !v.consumed_at) {
          v.consumed_at = new Date();
        }
      }
      return res([]);
    }

    if (sql.startsWith('INSERT INTO auth_email_verifications')) {
      const [userId, targetEmail, purpose, codeHash, ttlMin, ipHash] = values as [
        string,
        string,
        'change_primary' | 'add_backup',
        string,
        number,
        string,
      ];
      const now = new Date();
      this.emailVerifications.push({
        id: crypto.randomUUID(),
        user_id: userId,
        target_email_normalized: targetEmail,
        purpose,
        code_hash: codeHash,
        attempts: 0,
        expires_at: new Date(now.getTime() + ttlMin * 60 * 1000),
        consumed_at: null,
        ip_hash: ipHash,
        created_at: now,
      });
      return res([]);
    }

    if (sql.startsWith('SELECT id, code_hash, attempts FROM auth_email_verifications')) {
      const [userId, targetEmail, purpose] = values as [string, string, string];
      const now = Date.now();
      const match = this.emailVerifications
        .filter(
          (v) =>
            v.user_id === userId &&
            v.target_email_normalized === targetEmail &&
            v.purpose === purpose &&
            !v.consumed_at &&
            v.expires_at.getTime() > now
        )
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime());
      return res(match.slice(0, 1));
    }

    if (sql.startsWith('UPDATE auth_email_verifications SET attempts = attempts + 1')) {
      const [id, maxAttempts] = values as [string, number];
      const row = this.emailVerifications.find(
        (v) => v.id === id && !v.consumed_at && v.attempts < maxAttempts
      );
      if (!row) return res([]);
      row.attempts += 1;
      return res([{ attempts: row.attempts }]);
    }

    if (sql.startsWith('UPDATE auth_email_verifications SET consumed_at = NOW() WHERE id = $1')) {
      const [id] = values as [string];
      const row = this.emailVerifications.find((v) => v.id === id && !v.consumed_at);
      if (!row) return res([]);
      row.consumed_at = new Date();
      return res([{ id: row.id }]);
    }

    // auth_user_totp
    if (sql.startsWith('INSERT INTO auth_user_totp')) {
      const [userId, secretEncrypted] = values as [string, string];
      this.totpRows.set(userId, {
        user_id: userId,
        secret_encrypted: secretEncrypted,
        enabled_at: null,
        last_used_step: 0,
        failed_attempts: 0,
        locked_until: null,
      });
      return res([]);
    }

    if (sql.startsWith('SELECT secret_encrypted, enabled_at, last_used_step FROM auth_user_totp')) {
      const [userId] = values as [string];
      const row = this.totpRows.get(userId);
      return res(row ? [row] : []);
    }

    if (sql.startsWith('SELECT secret_encrypted, enabled_at, last_used_step, failed_attempts, locked_until FROM auth_user_totp')) {
      const [userId] = values as [string];
      const row = this.totpRows.get(userId);
      return res(row && row.enabled_at ? [row] : []);
    }

    if (sql.startsWith('UPDATE auth_user_totp SET enabled_at = COALESCE')) {
      const [userId, step] = values as [string, number];
      const row = this.totpRows.get(userId);
      if (row) {
        row.enabled_at = row.enabled_at ?? new Date();
        row.last_used_step = step;
        row.failed_attempts = 0;
        row.locked_until = null;
      }
      return res([]);
    }

    if (sql.startsWith('UPDATE auth_user_totp SET last_used_step = $2')) {
      const [userId, step] = values as [string, number];
      const row = this.totpRows.get(userId);
      if (row) {
        row.last_used_step = step;
        row.failed_attempts = 0;
        row.locked_until = null;
      }
      return res([]);
    }

    if (sql.startsWith('UPDATE auth_user_totp SET failed_attempts = $2')) {
      const [userId, failedAttempts, maxFailed, lockMin] = values as [
        string,
        number,
        number,
        number,
      ];
      const row = this.totpRows.get(userId);
      if (row) {
        row.failed_attempts = failedAttempts;
        if (failedAttempts >= maxFailed) {
          row.locked_until = new Date(Date.now() + lockMin * 60 * 1000);
        }
      }
      return res([]);
    }

    if (sql === 'DELETE FROM auth_user_totp WHERE user_id = $1') {
      const [userId] = values as [string];
      this.totpRows.delete(userId);
      return res([]);
    }

    // auth_totp_recovery_sessions
    if (sql.startsWith('UPDATE auth_totp_recovery_sessions SET used_at = NOW() WHERE user_id = $1')) {
      const [userId] = values as [string];
      for (const s of this.recoverySessions) {
        if (s.user_id === userId && !s.used_at) s.used_at = new Date();
      }
      return res([]);
    }

    if (sql.startsWith('INSERT INTO auth_totp_recovery_sessions')) {
      const [userId, newEmail, tokenHash, otpHash, ttlMin] = values as [
        string,
        string,
        string,
        string,
        number,
      ];
      const now = new Date();
      this.recoverySessions.push({
        id: crypto.randomUUID(),
        user_id: userId,
        new_email_normalized: newEmail,
        token_hash: tokenHash,
        otp_hash: otpHash,
        attempts: 0,
        expires_at: new Date(now.getTime() + ttlMin * 60 * 1000),
        used_at: null,
        created_at: now,
      });
      return res([]);
    }

    if (sql.startsWith('SELECT id, user_id, new_email_normalized, otp_hash, attempts FROM auth_totp_recovery_sessions')) {
      const [tokenHash] = values as [string];
      const now = Date.now();
      const row = this.recoverySessions.find(
        (s) => s.token_hash === tokenHash && !s.used_at && s.expires_at.getTime() > now
      );
      return res(row ? [row] : []);
    }

    if (sql.startsWith('UPDATE auth_totp_recovery_sessions SET attempts = attempts + 1')) {
      const [id, maxAttempts] = values as [string, number];
      const row = this.recoverySessions.find(
        (s) => s.id === id && !s.used_at && s.attempts < maxAttempts
      );
      if (!row) return res([]);
      row.attempts += 1;
      return res([{ attempts: row.attempts }]);
    }

    if (sql.startsWith('UPDATE auth_totp_recovery_sessions SET used_at = NOW() WHERE id = $1')) {
      const [id] = values as [string];
      const row = this.recoverySessions.find((s) => s.id === id && !s.used_at);
      if (!row) return res([]);
      row.used_at = new Date();
      return res([{ id: row.id }]);
    }

    // Refresh tokens & subscriptions
    if (sql.startsWith('INSERT INTO auth_refresh_tokens')) {
      const [userId, familyId, tokenHash, ttlDays] = values as [string, string, string, number];
      this.refreshTokens.push({
        id: crypto.randomUUID(),
        user_id: userId,
        family_id: familyId,
        token_hash: tokenHash,
        expires_at: new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000),
        rotated_at: null,
        revoked_at: null,
      });
      return res([]);
    }

    if (sql.startsWith('UPDATE auth_refresh_tokens SET revoked_at = NOW() WHERE user_id = $1')) {
      const [userId] = values as [string];
      for (const t of this.refreshTokens) {
        if (t.user_id === userId && !t.revoked_at) t.revoked_at = new Date();
      }
      return res([]);
    }

    if (sql.startsWith('SELECT plan, status, current_period_end, cancel_at_period_end FROM billing_subscriptions')) {
      return res([
        {
          plan: 'nova',
          status: 'active',
          current_period_end: null,
          cancel_at_period_end: false,
        },
      ]);
    }

    throw new Error(`Unhandled SQL in SecurityInMemoryDb: ${sql}`);
  }
}

describe('totpCrypto utility (RFC 6238 + AES-256-GCM)', () => {
  it('interoperates 100% with speakeasy TOTP codes and enforces replay protection', () => {
    const secret = generateTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);

    const nowMs = Date.now();
    const step = getCurrentTotpStep(nowMs);
    const speakeasyCode = speakeasy.totp({
      secret,
      encoding: 'base32',
      time: Math.floor(nowMs / 1000),
      step: 30,
      digits: 6,
    });
    const ownCode = computeTotpCodeForStep(secret, step);
    expect(ownCode).toBe(speakeasyCode);

    const first = verifyTotpCode(secret, speakeasyCode, 0, nowMs, 1);
    expect(first).toEqual({ valid: true, matchedStep: step });

    // Same step must be rejected once recorded as lastUsedStep
    const replay = verifyTotpCode(secret, speakeasyCode, step, nowMs, 1);
    expect(replay).toEqual({ valid: false, matchedStep: null });
  });

  it('encrypts and decrypts TOTP secrets cleanly with AES-256-GCM', () => {
    const secret = generateTotpSecret();
    const enc = encryptTotpSecret(secret, 'unit-test-key-material');
    expect(enc.startsWith('v1:')).toBe(true);
    expect(enc).not.toContain(secret);
    expect(decryptTotpSecret(enc, 'unit-test-key-material')).toBe(secret);
    expect(() => decryptTotpSecret(enc, 'wrong-key')).toThrow();
  });
});

describe('Login Backup & TOTP API (/v1/auth/*)', () => {
  let app: express.Express;
  let db: SecurityInMemoryDb;
  let planJwtService: PlanJwtService;
  let sentOtps: Array<{ email: string; code: string; locale: string }>;
  let securityEvents: Array<{ email: string; event: string }>;
  let stripeUpdateMock: jest.Mock;
  let userId: string;
  let bearerToken: string;

  beforeEach(() => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    planJwtService = new PlanJwtService({ privateKeyPem: privateKey, publicKeyPem: publicKey });
    db = new SecurityInMemoryDb();
    sentOtps = [];
    securityEvents = [];
    stripeUpdateMock = jest.fn().mockResolvedValue({});

    userId = crypto.randomUUID();
    db.users.push({
      id: userId,
      email_normalized: 'alice@example.ch',
      backup_email_normalized: null,
      backup_email_verified_at: null,
      stripe_customer_id: 'cus_test_123',
      locale: 'de',
    });

    const authService = new HeadlessAuthService({
      db,
      planJwtService,
      otpPepper: 'test-pepper-at-least-32-chars-long-123456',
      totpEncryptionKey: 'test-totp-key-at-least-32-chars-long-654321',
      stripeClient: {
        customers: { update: stripeUpdateMock } as any,
      },
      emailService: {
        sendOtpCode: async (email, code, locale = 'de') => {
          sentOtps.push({ email, code, locale });
        },
        sendSecurityNotification: async (email, event) => {
          securityEvents.push({ email, event });
        },
      },
    });

    app = createApp({ authService, planJwtService });
    bearerToken = planJwtService.signPlanToken(userId, {
      plan: 'nova',
      status: 'active',
      currentPeriodEnd: null,
    }).token;
  });

  it('links backup email, allows login via backup email with notification, and promotes backup email with Stripe sync', async () => {
    // 1. Initial security status
    const initialStatus = await injectRequest(app, {
      method: 'GET',
      path: '/v1/auth/security',
      headers: { Authorization: `Bearer ${bearerToken}` },
    });
    expect(initialStatus.status).toBe(200);
    expect(initialStatus.json()).toEqual({
      primaryEmail: 'alice@example.ch',
      backupEmail: null,
      backupEmailVerifiedAt: null,
      totpEnabled: false,
      totpEnabledAt: null,
    });

    // 2. Request & verify backup email
    const reqBackup = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/backup-email/request',
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ backupEmail: 'alice.backup@example.ch', locale: 'de' }),
    });
    expect(reqBackup.status).toBe(200);
    const backupOtp = sentOtps[sentOtps.length - 1]!;
    expect(backupOtp.email).toBe('alice.backup@example.ch');

    const verifyBackup = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/backup-email/verify',
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ backupEmail: 'alice.backup@example.ch', code: backupOtp.code }),
    });
    expect(verifyBackup.status).toBe(200);
    expect(verifyBackup.json().backupEmail).toBe('alice.backup@example.ch');
    expect(securityEvents).toContainEqual({
      email: 'alice@example.ch',
      event: 'backup_email_added',
    });

    // 3. Login directly via backup email (standard /v1/auth/otp/request + /verify)
    const otpReq = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/otp/request',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'alice.backup@example.ch', mode: 'login' }),
    });
    expect(otpReq.status).toBe(200);
    const loginOtp = sentOtps[sentOtps.length - 1]!;
    expect(loginOtp.email).toBe('alice.backup@example.ch');

    const otpVerify = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/otp/verify',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'alice.backup@example.ch', code: loginOtp.code, mode: 'login' }),
    });
    expect(otpVerify.status).toBe(200);
    expect(otpVerify.json().loggedInVia).toBe('backup');
    expect(otpVerify.json().primaryEmail).toBe('alice@example.ch');
    expect(securityEvents).toContainEqual({
      email: 'alice@example.ch',
      event: 'backup_email_login',
    });

    // 4. Promote backup email to primary -> syncs Stripe Customer email
    const promote = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/email/promote-backup',
      headers: { Authorization: `Bearer ${bearerToken}` },
    });
    expect(promote.status).toBe(200);
    expect(promote.json().primaryEmail).toBe('alice.backup@example.ch');
    expect(promote.json().backupEmail).toBeNull();
    expect(promote.json().planToken).toBeTruthy();
    expect(stripeUpdateMock).toHaveBeenCalledWith('cus_test_123', {
      email: 'alice.backup@example.ch',
    });
  });

  it('sets up TOTP, executes full TOTP account recovery, revokes old refresh tokens, and syncs Stripe', async () => {
    // Seed an active old refresh token for Alice
    db.refreshTokens.push({
      id: crypto.randomUUID(),
      user_id: userId,
      family_id: crypto.randomUUID(),
      token_hash: 'old-refresh-hash',
      expires_at: new Date(Date.now() + 86400000),
      rotated_at: null,
      revoked_at: null,
    });

    // 1. Setup TOTP
    const setupRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/totp/setup',
      headers: { Authorization: `Bearer ${bearerToken}` },
    });
    expect(setupRes.status).toBe(200);
    const { manualKey, otpauthUri } = setupRes.json();
    expect(manualKey).toMatch(/^[A-Z2-7]{32}$/);
    expect(otpauthUri).toContain('otpauth://totp/StarArc:');

    // 2. Confirm TOTP with a valid code from step - 1 (so step is still unused for recovery)
    const step = getCurrentTotpStep();
    const confirmCode = computeTotpCodeForStep(manualKey, step - 1);
    const confirmRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/totp/confirm',
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ code: confirmCode }),
    });
    expect(confirmRes.status).toBe(200);
    expect(confirmRes.json().totpEnabled).toBe(true);

    // 3. Replaying the exact same confirm code during recovery must fail!
    const replayRecovery = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/recovery/totp/start',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountEmail: 'alice@example.ch',
        totpCode: confirmCode,
        newEmail: 'alice.recovered@example.ch',
      }),
    });
    expect(replayRecovery.status).toBe(401);

    // 4. Start TOTP recovery with next valid code (current step)
    const recoveryTotpCode = computeTotpCodeForStep(manualKey, step);
    const startRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/recovery/totp/start',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountEmail: 'alice@example.ch',
        totpCode: recoveryTotpCode,
        newEmail: 'alice.recovered@example.ch',
        locale: 'de',
      }),
    });
    expect(startRes.status).toBe(200);
    const { recoveryToken } = startRes.json();
    expect(recoveryToken).toBeTruthy();
    const newEmailOtp = sentOtps[sentOtps.length - 1]!;
    expect(newEmailOtp.email).toBe('alice.recovered@example.ch');

    // 5. Complete TOTP recovery
    const completeRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/recovery/totp/complete',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recoveryToken, code: newEmailOtp.code }),
    });
    expect(completeRes.status).toBe(200);
    expect(completeRes.json().primaryEmail).toBe('alice.recovered@example.ch');
    expect(completeRes.json().planToken).toBeTruthy();
    expect(completeRes.headers['set-cookie']).toContain('stararc_refresh=');

    // Verify old refresh token was revoked and Stripe was synced
    expect(db.refreshTokens[0]?.revoked_at).not.toBeNull();
    expect(stripeUpdateMock).toHaveBeenCalledWith('cus_test_123', {
      email: 'alice.recovered@example.ch',
    });
    expect(securityEvents).toContainEqual({
      email: 'alice@example.ch',
      event: 'totp_recovery_completed',
    });
    expect(securityEvents).toContainEqual({
      email: 'alice.recovered@example.ch',
      event: 'totp_recovery_completed',
    });
  });

  it('locks TOTP after 5 consecutive failed recovery attempts (anti brute-force)', async () => {
    const setupRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/totp/setup',
      headers: { Authorization: `Bearer ${bearerToken}` },
    });
    const { manualKey } = setupRes.json();
    const validCode = computeTotpCodeForStep(manualKey, getCurrentTotpStep() - 1);
    await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/totp/confirm',
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ code: validCode }),
    });

    for (let i = 0; i < 5; i++) {
      const failRes = await injectRequest(app, {
        method: 'POST',
        path: '/v1/auth/recovery/totp/start',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountEmail: 'alice@example.ch',
          totpCode: '000000',
          newEmail: 'hacker@example.ch',
        }),
      });
      expect(failRes.status).toBe(401);
    }

    // 6th attempt must be locked out with HTTP 429 even with a valid code
    const lockedRes = await injectRequest(app, {
      method: 'POST',
      path: '/v1/auth/recovery/totp/start',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountEmail: 'alice@example.ch',
        totpCode: computeTotpCodeForStep(manualKey, getCurrentTotpStep()),
        newEmail: 'alice.new@example.ch',
      }),
    });
    expect(lockedRes.status).toBe(429);
    expect(lockedRes.json().code).toBe('TOTP_LOCKED');
  });
});
