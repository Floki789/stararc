import crypto from 'crypto';
import { Pool, QueryResult, QueryResultRow } from 'pg';
import { pool as defaultPool } from '../database/connection';
import { EmailService, getEmailService } from './emailService';
import {
  getPlanJwtService,
  PlanJwtService,
  PlanTier,
  SubscriptionSnapshot,
  SubscriptionStatus,
} from './planJwtService';

export interface Queryable {
  query<T extends QueryResultRow = any>(text: string, values?: unknown[]): Promise<QueryResult<T>>;
}

export class HeadlessApiError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'HeadlessApiError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export type OtpMode = 'login' | 'upgrade';

export interface AuthTokenBundle {
  planToken: string;
  refreshToken: string;
  plan: PlanTier;
  status: SubscriptionStatus;
  currentPeriodEnd: number | null;
  entitlements: string[];
  expiresAt: number;
}

const OTP_TTL_MINUTES = 10;
const OTP_MAX_ATTEMPTS = 5;
const OTP_RESEND_AFTER_SECONDS = 60;
const OTP_RATE_LIMIT_WINDOW_MINUTES = 15;
const OTP_MAX_PER_EMAIL_WINDOW = 3;
const OTP_MAX_PER_IP_WINDOW = 15;
const REFRESH_TOKEN_TTL_DAYS = 90;

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(rawEmail: string): string {
  return rawEmail.trim().toLowerCase();
}

export function isValidEmail(email: string): boolean {
  return email.length > 3 && email.length <= 254 && EMAIL_REGEX.test(email);
}

export function generateOtpCode(): string {
  return crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
}

export function hashOpaqueToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function generateRefreshToken(): string {
  return crypto.randomBytes(48).toString('base64url');
}

export interface HeadlessAuthServiceDeps {
  db?: Queryable | Pool;
  emailService?: Pick<EmailService, 'sendOtpCode'>;
  planJwtService?: PlanJwtService;
  otpPepper?: string;
}

export class HeadlessAuthService {
  private readonly db: Queryable;
  private readonly emailService: Pick<EmailService, 'sendOtpCode'>;
  private readonly planJwtService: PlanJwtService;
  private readonly otpPepper: string;

  constructor(deps: HeadlessAuthServiceDeps = {}) {
    this.db = deps.db ?? defaultPool;
    this.emailService = deps.emailService ?? getEmailService();
    this.planJwtService = deps.planJwtService ?? getPlanJwtService();
    this.otpPepper =
      deps.otpPepper ??
      process.env.OTP_PEPPER ??
      process.env.EMAIL_HASH_SALT ??
      'dev-insecure-otp-pepper';

    if (
      process.env.NODE_ENV === 'production' &&
      !deps.otpPepper &&
      !process.env.OTP_PEPPER
    ) {
      console.warn('⚠️ OTP_PEPPER is not set in production — configure OTP_PEPPER env var!');
    }
  }

  public hashOtpCode(emailNormalized: string, code: string): string {
    return crypto
      .createHmac('sha256', this.otpPepper)
      .update(`${emailNormalized}:${code}`, 'utf8')
      .digest('hex');
  }

  public hashIp(ip: string): string {
    return crypto
      .createHmac('sha256', this.otpPepper)
      .update(`ip:${ip}`, 'utf8')
      .digest('hex');
  }

  public async requestOtp(
    rawEmail: string,
    locale: string = 'de',
    clientIp: string = 'unknown',
    mode: OtpMode = 'login'
  ): Promise<{ ok: true; resendAfterSeconds: number }> {
    const emailNormalized = normalizeEmail(rawEmail);
    if (!isValidEmail(emailNormalized)) {
      throw new HeadlessApiError(400, 'INVALID_EMAIL', 'Please provide a valid email address');
    }

    const ipHash = this.hashIp(clientIp);

    // Per-email and per-IP DB rate limits (15-minute window)
    const rateCheck = await this.db.query<{ email_count: string; ip_count: string }>(
      `SELECT
         COUNT(*) FILTER (WHERE email_normalized = $1)::text AS email_count,
         COUNT(*) FILTER (WHERE ip_hash = $2)::text AS ip_count
       FROM auth_otp_codes
       WHERE created_at > NOW() - ($3 * INTERVAL '1 minute')`,
      [emailNormalized, ipHash, OTP_RATE_LIMIT_WINDOW_MINUTES]
    );

    const emailCount = parseInt(rateCheck.rows[0]?.email_count ?? '0', 10);
    const ipCount = parseInt(rateCheck.rows[0]?.ip_count ?? '0', 10);

    // IP rate limit first (before account existence check)
    if (ipCount >= OTP_MAX_PER_IP_WINDOW) {
      return { ok: true, resendAfterSeconds: OTP_RESEND_AFTER_SECONDS };
    }

    // In login mode, only send OTP for existing StarArc accounts
    if (mode === 'login') {
      const existing = await this.db.query<{ id: string }>(
        `SELECT id FROM auth_users WHERE email_normalized = $1 LIMIT 1`,
        [emailNormalized]
      );
      if (existing.rows.length === 0) {
        throw new HeadlessApiError(
          404,
          'account_not_found',
          'Für diese E-Mail-Adresse wurde kein StarArc-Konto gefunden.'
        );
      }
    }

    if (emailCount >= OTP_MAX_PER_EMAIL_WINDOW) {
      return { ok: true, resendAfterSeconds: OTP_RESEND_AFTER_SECONDS };
    }

    const code = generateOtpCode();
    const codeHash = this.hashOtpCode(emailNormalized, code);

    // Invalidate any previous unconsumed codes for this email
    await this.db.query(
      `UPDATE auth_otp_codes
       SET consumed_at = NOW()
       WHERE email_normalized = $1 AND consumed_at IS NULL`,
      [emailNormalized]
    );

    // Store hashed OTP with 10-minute TTL
    await this.db.query(
      `INSERT INTO auth_otp_codes (email_normalized, code_hash, expires_at, ip_hash)
       VALUES ($1, $2, NOW() + ($3 * INTERVAL '1 minute'), $4)`,
      [emailNormalized, codeHash, OTP_TTL_MINUTES, ipHash]
    );

    await this.emailService.sendOtpCode(emailNormalized, code, locale);

    return { ok: true, resendAfterSeconds: OTP_RESEND_AFTER_SECONDS };
  }

  public async verifyOtp(
    rawEmail: string,
    rawCode: string,
    mode: OtpMode = 'login'
  ): Promise<AuthTokenBundle> {
    const emailNormalized = normalizeEmail(rawEmail);
    const code = rawCode.replace(/\s+/g, '').trim();

    if (!isValidEmail(emailNormalized)) {
      throw new HeadlessApiError(400, 'INVALID_EMAIL', 'Please provide a valid email address');
    }

    if (!/^\d{6}$/.test(code)) {
      throw new HeadlessApiError(400, 'INVALID_OTP_FORMAT', 'Verification code must be 6 digits');
    }

    const otpResult = await this.db.query<{
      id: string;
      code_hash: string;
      attempts: number;
      expires_at: Date | string;
    }>(
      `SELECT id, code_hash, attempts, expires_at
       FROM auth_otp_codes
       WHERE email_normalized = $1
         AND consumed_at IS NULL
         AND expires_at > NOW()
       ORDER BY created_at DESC
       LIMIT 1`,
      [emailNormalized]
    );

    const otpRow = otpResult.rows[0];
    if (!otpRow || otpRow.attempts >= OTP_MAX_ATTEMPTS) {
      throw new HeadlessApiError(401, 'INVALID_OTP', 'Invalid or expired verification code');
    }

    const expectedHash = this.hashOtpCode(emailNormalized, code);
    const expectedBuf = Buffer.from(expectedHash, 'hex');
    const actualBuf = Buffer.from(otpRow.code_hash, 'hex');

    const isMatch =
      expectedBuf.length === actualBuf.length &&
      crypto.timingSafeEqual(expectedBuf, actualBuf);

    if (!isMatch) {
      const nextAttempts = otpRow.attempts + 1;
      if (nextAttempts >= OTP_MAX_ATTEMPTS) {
        await this.db.query(
          `UPDATE auth_otp_codes
           SET attempts = attempts + 1, consumed_at = NOW()
           WHERE id = $1`,
          [otpRow.id]
        );
      } else {
        await this.db.query(
          `UPDATE auth_otp_codes
           SET attempts = attempts + 1
           WHERE id = $1`,
          [otpRow.id]
        );
      }
      throw new HeadlessApiError(401, 'INVALID_OTP', 'Invalid or expired verification code');
    }

    // Atomically consume the OTP code to prevent concurrent double-use
    const consumeResult = await this.db.query<{ id: string }>(
      `UPDATE auth_otp_codes
       SET consumed_at = NOW()
       WHERE id = $1 AND consumed_at IS NULL
       RETURNING id`,
      [otpRow.id]
    );

    if (consumeResult.rows.length === 0) {
      throw new HeadlessApiError(401, 'INVALID_OTP', 'Invalid or expired verification code');
    }

    // Only allow creating a new user in 'upgrade' mode; in 'login' mode require existing account
    if (mode === 'upgrade') {
      await this.db.query(
        `INSERT INTO auth_users (email_normalized)
         VALUES ($1)
         ON CONFLICT (email_normalized) DO NOTHING`,
        [emailNormalized]
      );
    }

    const userResult = await this.db.query<{ id: string }>(
      `SELECT id FROM auth_users WHERE email_normalized = $1 LIMIT 1`,
      [emailNormalized]
    );

    const userId = userResult.rows[0]?.id;
    if (!userId) {
      if (mode === 'login') {
        throw new HeadlessApiError(
          404,
          'account_not_found',
          'Für diese E-Mail-Adresse wurde kein StarArc-Konto gefunden.'
        );
      }
      throw new HeadlessApiError(500, 'USER_PROVISION_FAILED', 'Failed to resolve user account');
    }

    return this.issueTokensForUser(userId);
  }

  public async refreshSession(rawRefreshToken: string): Promise<AuthTokenBundle> {
    const refreshToken = typeof rawRefreshToken === 'string' ? rawRefreshToken.trim() : '';
    if (!refreshToken) {
      throw new HeadlessApiError(401, 'INVALID_REFRESH_TOKEN', 'Refresh token is required');
    }

    const tokenHash = hashOpaqueToken(refreshToken);

    const tokenResult = await this.db.query<{
      id: string;
      user_id: string;
      family_id: string;
      expires_at: Date | string;
      rotated_at: Date | string | null;
      revoked_at: Date | string | null;
    }>(
      `SELECT id, user_id, family_id, expires_at, rotated_at, revoked_at
       FROM auth_refresh_tokens
       WHERE token_hash = $1`,
      [tokenHash]
    );

    const tokenRow = tokenResult.rows[0];
    if (!tokenRow) {
      throw new HeadlessApiError(401, 'INVALID_REFRESH_TOKEN', 'Invalid refresh token');
    }

    // Reuse detection: if token was already rotated or revoked, revoke the entire token family
    if (tokenRow.rotated_at !== null || tokenRow.revoked_at !== null) {
      await this.db.query(
        `UPDATE auth_refresh_tokens
         SET revoked_at = NOW()
         WHERE family_id = $1 AND revoked_at IS NULL`,
        [tokenRow.family_id]
      );
      throw new HeadlessApiError(
        401,
        'REFRESH_TOKEN_REUSE',
        'Refresh token reuse detected. Session family has been revoked.'
      );
    }

    const expiresAtMs = new Date(tokenRow.expires_at).getTime();
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
      throw new HeadlessApiError(401, 'REFRESH_TOKEN_EXPIRED', 'Refresh token has expired');
    }

    // Atomically mark this token as rotated
    const rotateResult = await this.db.query<{ id: string }>(
      `UPDATE auth_refresh_tokens
       SET rotated_at = NOW()
       WHERE id = $1 AND rotated_at IS NULL AND revoked_at IS NULL
       RETURNING id`,
      [tokenRow.id]
    );

    if (rotateResult.rows.length === 0) {
      await this.db.query(
        `UPDATE auth_refresh_tokens
         SET revoked_at = NOW()
         WHERE family_id = $1 AND revoked_at IS NULL`,
        [tokenRow.family_id]
      );
      throw new HeadlessApiError(
        401,
        'REFRESH_TOKEN_REUSE',
        'Concurrent refresh token reuse detected. Session family has been revoked.'
      );
    }

    return this.issueTokensForUser(tokenRow.user_id, tokenRow.family_id);
  }

  public async logout(rawRefreshToken: string): Promise<void> {
    const refreshToken = typeof rawRefreshToken === 'string' ? rawRefreshToken.trim() : '';
    if (!refreshToken) {
      return;
    }

    const tokenHash = hashOpaqueToken(refreshToken);
    await this.db.query(
      `UPDATE auth_refresh_tokens
       SET revoked_at = NOW()
       WHERE token_hash = $1 AND revoked_at IS NULL`,
      [tokenHash]
    );
  }

  /**
   * Permanently delete a user account along with their Cloud Vault, Vault History,
   * refresh tokens, unconsumed OTP codes, and billing subscription linkage (Section 4.5).
   * Uses a single atomic transaction when backed by a PostgreSQL Pool; PostgreSQL
   * ON DELETE CASCADE also enforces cascading deletion on auth_users(id).
   */
  public async deleteAccount(userId: string): Promise<{ deleted: boolean }> {
    const trimmedUserId = typeof userId === 'string' ? userId.trim() : '';
    if (!trimmedUserId) {
      throw new HeadlessApiError(400, 'INVALID_USER_ID', 'User ID is required');
    }

    const executeDeletes = async (runner: Queryable): Promise<{ deleted: boolean }> => {
      await runner.query(`DELETE FROM vault_blob_history WHERE user_id = $1`, [trimmedUserId]);
      await runner.query(`DELETE FROM vault_blobs WHERE user_id = $1`, [trimmedUserId]);
      await runner.query(`DELETE FROM auth_refresh_tokens WHERE user_id = $1`, [trimmedUserId]);
      await runner.query(`DELETE FROM billing_subscriptions WHERE user_id = $1`, [trimmedUserId]);
      const userDel = await runner.query<{ id: string; email_normalized?: string }>(
        `DELETE FROM auth_users WHERE id = $1 RETURNING id, email_normalized`,
        [trimmedUserId]
      );

      const deletedEmail = userDel.rows[0]?.email_normalized;
      if (deletedEmail) {
        await runner.query(`DELETE FROM auth_otp_codes WHERE email_normalized = $1`, [deletedEmail]);
      }

      return { deleted: (userDel.rowCount ?? userDel.rows.length) > 0 };
    };

    const maybePool = this.db as Partial<Pool>;
    if (typeof maybePool.connect === 'function') {
      const client = await maybePool.connect();
      try {
        await client.query('BEGIN');
        const result = await executeDeletes(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }

    return executeDeletes(this.db);
  }

  public async getSubscriptionSnapshot(userId: string): Promise<SubscriptionSnapshot> {
    const subResult = await this.db.query<{
      plan: PlanTier;
      status: SubscriptionStatus;
      current_period_end: Date | string | null;
      cancel_at_period_end: boolean;
    }>(
      `SELECT plan, status, current_period_end, cancel_at_period_end
       FROM billing_subscriptions
       WHERE user_id = $1`,
      [userId]
    );

    const row = subResult.rows[0];
    if (!row) {
      return {
        plan: 'free',
        status: 'inactive',
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
      };
    }

    return {
      plan: row.plan,
      status: row.status,
      currentPeriodEnd: row.current_period_end ? new Date(row.current_period_end) : null,
      cancelAtPeriodEnd: row.cancel_at_period_end,
    };
  }

  public async issueTokensForUser(
    userId: string,
    existingFamilyId?: string
  ): Promise<AuthTokenBundle> {
    const familyId = existingFamilyId ?? crypto.randomUUID();
    const newRefreshToken = generateRefreshToken();
    const newRefreshHash = hashOpaqueToken(newRefreshToken);

    await this.db.query(
      `INSERT INTO auth_refresh_tokens (user_id, family_id, token_hash, expires_at)
       VALUES ($1, $2, $3, NOW() + ($4 * INTERVAL '1 day'))`,
      [userId, familyId, newRefreshHash, REFRESH_TOKEN_TTL_DAYS]
    );

    const snapshot = await this.getSubscriptionSnapshot(userId);
    const { token: planToken, payload } = this.planJwtService.signPlanToken(userId, snapshot);

    return {
      planToken,
      refreshToken: newRefreshToken,
      plan: payload.plan,
      status: payload.status,
      currentPeriodEnd: payload.currentPeriodEnd,
      entitlements: payload.entitlements,
      expiresAt: payload.exp,
    };
  }
}

let defaultAuthService: HeadlessAuthService | null = null;

export function getHeadlessAuthService(): HeadlessAuthService {
  if (!defaultAuthService) {
    defaultAuthService = new HeadlessAuthService();
  }
  return defaultAuthService;
}
