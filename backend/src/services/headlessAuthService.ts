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
export type UserLocale = 'de' | 'en';

export function normalizeLocale(rawLocale?: string): UserLocale {
  return typeof rawLocale === 'string' && rawLocale.trim().toLowerCase().startsWith('en')
    ? 'en'
    : 'de';
}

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

const MIN_PRODUCTION_OTP_PEPPER_LENGTH = 32;
const MAX_PENDING_LOCALES = 5000;

export class HeadlessAuthService {
  private readonly db: Queryable;
  private readonly emailService: Pick<EmailService, 'sendOtpCode'>;
  private readonly planJwtService: PlanJwtService;
  private readonly otpPepper: string;
  private readonly pendingLocales = new Map<string, UserLocale>();

  constructor(deps: HeadlessAuthServiceDeps = {}) {
    this.db = deps.db ?? defaultPool;
    this.emailService = deps.emailService ?? getEmailService();
    this.planJwtService = deps.planJwtService ?? getPlanJwtService();

    if (process.env.NODE_ENV === 'production') {
      const prodPepper = (deps.otpPepper ?? process.env.OTP_PEPPER ?? '').trim();
      if (prodPepper.length < MIN_PRODUCTION_OTP_PEPPER_LENGTH) {
        throw new Error(
          `OTP_PEPPER must be configured with at least ${MIN_PRODUCTION_OTP_PEPPER_LENGTH} characters in production`
        );
      }
      this.otpPepper = prodPepper;
    } else {
      this.otpPepper =
        deps.otpPepper ??
        process.env.OTP_PEPPER ??
        process.env.EMAIL_HASH_SALT ??
        'dev-insecure-otp-pepper';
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

  private rememberPendingLocale(emailNormalized: string, locale: UserLocale): void {
    if (this.pendingLocales.size >= MAX_PENDING_LOCALES && !this.pendingLocales.has(emailNormalized)) {
      const oldestKey = this.pendingLocales.keys().next().value;
      if (oldestKey !== undefined) {
        this.pendingLocales.delete(oldestKey);
      }
    }
    this.pendingLocales.set(emailNormalized, locale);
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

    const normalizedLocale = normalizeLocale(locale);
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

    // In login mode, only send OTP for existing StarArc accounts — return uniform 200 to prevent email enumeration
    if (mode === 'login') {
      const existing = await this.db.query<{ id: string }>(
        `SELECT id FROM auth_users WHERE email_normalized = $1 LIMIT 1`,
        [emailNormalized]
      );
      if (existing.rows.length === 0) {
        return { ok: true, resendAfterSeconds: OTP_RESEND_AFTER_SECONDS };
      }
      await this.db.query(
        `UPDATE auth_users SET locale = $2, updated_at = NOW() WHERE email_normalized = $1`,
        [emailNormalized, normalizedLocale]
      );
    } else {
      this.rememberPendingLocale(emailNormalized, normalizedLocale);
      await this.db.query(
        `UPDATE auth_users SET locale = $2, updated_at = NOW() WHERE email_normalized = $1`,
        [emailNormalized, normalizedLocale]
      );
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

    await this.emailService.sendOtpCode(emailNormalized, code, normalizedLocale);

    return { ok: true, resendAfterSeconds: OTP_RESEND_AFTER_SECONDS };
  }

  public async verifyOtp(
    rawEmail: string,
    rawCode: string,
    mode: OtpMode = 'login',
    locale?: string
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

    // Atomically increment attempts before comparing hash so concurrent brute-force bursts
    // can never exceed OTP_MAX_ATTEMPTS.
    const attemptResult = await this.db.query<{ attempts: number }>(
      `UPDATE auth_otp_codes
       SET attempts = attempts + 1
       WHERE id = $1 AND attempts < $2 AND consumed_at IS NULL
       RETURNING attempts`,
      [otpRow.id, OTP_MAX_ATTEMPTS]
    );

    const updatedAttempts = attemptResult.rows[0]?.attempts;
    if (updatedAttempts === undefined) {
      throw new HeadlessApiError(401, 'INVALID_OTP', 'Invalid or expired verification code');
    }

    const expectedHash = this.hashOtpCode(emailNormalized, code);
    const expectedBuf = Buffer.from(expectedHash, 'hex');
    const actualBuf = Buffer.from(otpRow.code_hash, 'hex');

    const isMatch =
      expectedBuf.length === actualBuf.length &&
      crypto.timingSafeEqual(expectedBuf, actualBuf);

    if (!isMatch) {
      if (updatedAttempts >= OTP_MAX_ATTEMPTS) {
        await this.db.query(
          `UPDATE auth_otp_codes
           SET consumed_at = NOW()
           WHERE id = $1 AND consumed_at IS NULL`,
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

    const resolvedLocale: UserLocale =
      typeof locale === 'string' && locale.trim()
        ? normalizeLocale(locale)
        : this.pendingLocales.get(emailNormalized) ?? 'de';
    this.pendingLocales.delete(emailNormalized);

    // Only allow creating a new user in 'upgrade' mode; in 'login' mode require existing account
    if (mode === 'upgrade') {
      await this.db.query(
        `INSERT INTO auth_users (email_normalized, locale)
         VALUES ($1, $2)
         ON CONFLICT (email_normalized) DO UPDATE SET locale = EXCLUDED.locale, updated_at = NOW()`,
        [emailNormalized, resolvedLocale]
      );
    } else if (typeof locale === 'string' && locale.trim()) {
      await this.db.query(
        `UPDATE auth_users SET locale = $2, updated_at = NOW() WHERE email_normalized = $1`,
        [emailNormalized, resolvedLocale]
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

  /**
   * Purge expired or consumed OTP records older than `olderThanHours` (defaults to 24h so the
   * 15-minute request rate-limit window remains intact).
   */
  public async cleanupExpiredOtpCodes(olderThanHours: number = 24): Promise<number> {
    const safeHours =
      Number.isFinite(olderThanHours) && olderThanHours >= 0 ? olderThanHours : 24;
    const res = await this.db.query<{ id: string }>(
      `DELETE FROM auth_otp_codes
       WHERE (consumed_at IS NOT NULL AND consumed_at <= NOW() - ($1 * INTERVAL '1 hour'))
          OR expires_at <= NOW() - ($1 * INTERVAL '1 hour')
       RETURNING id`,
      [safeHours]
    );
    return res.rowCount ?? res.rows.length;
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
