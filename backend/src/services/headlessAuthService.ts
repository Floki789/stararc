import crypto from 'crypto';
import { Pool, QueryResult, QueryResultRow } from 'pg';
import Stripe from 'stripe';
import { pool as defaultPool } from '../database/connection';
import {
  buildTotpOtpauthUri,
  decryptTotpSecret,
  encryptTotpSecret,
  generateTotpSecret,
  verifyTotpCode,
} from '../utils/totpCrypto';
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
  loggedInVia?: 'primary' | 'backup';
  primaryEmail?: string;
}

export interface AccountSecurityStatus {
  primaryEmail: string;
  backupEmail: string | null;
  backupEmailVerifiedAt: string | null;
  totpEnabled: boolean;
  totpEnabledAt: string | null;
}

export interface EmailChangeResult {
  ok: true;
  primaryEmail: string;
  backupEmail: string | null;
  planToken: string;
  refreshToken: string;
}

export interface TotpSetupResult {
  otpauthUri: string;
  manualKey: string;
  issuer: string;
  accountName: string;
}

export interface TotpStatusResult {
  ok: true;
  totpEnabled: boolean;
  totpEnabledAt: string | null;
}

export interface TotpRecoveryStartResult {
  ok: true;
  recoveryToken: string;
  newEmail: string;
  resendAfterSeconds: number;
}

type EmailVerificationPurpose = 'change_primary' | 'add_backup';

const OTP_TTL_MINUTES = 10;
const OTP_MAX_ATTEMPTS = 5;
const OTP_RESEND_AFTER_SECONDS = 60;
const OTP_RATE_LIMIT_WINDOW_MINUTES = 15;
const OTP_MAX_PER_EMAIL_WINDOW = 3;
const OTP_MAX_PER_IP_WINDOW = 15;
const REFRESH_TOKEN_TTL_DAYS = 90;
const TOTP_MAX_FAILED_ATTEMPTS = 5;
const TOTP_LOCKOUT_MINUTES = 30;
const TOTP_RECOVERY_TTL_MINUTES = 10;
const TOTP_ISSUER = 'StarArc';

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
  emailService?: Pick<EmailService, 'sendOtpCode'> &
    Partial<Pick<EmailService, 'sendSecurityNotification'>>;
  planJwtService?: PlanJwtService;
  otpPepper?: string;
  totpEncryptionKey?: string;
  stripeClient?: Pick<Stripe, 'customers'>;
}

const MIN_PRODUCTION_OTP_PEPPER_LENGTH = 32;
const MAX_PENDING_LOCALES = 5000;

export class HeadlessAuthService {
  private readonly db: Queryable;
  private readonly emailService: Pick<EmailService, 'sendOtpCode'> &
    Partial<Pick<EmailService, 'sendSecurityNotification'>>;
  private readonly planJwtService: PlanJwtService;
  private readonly otpPepper: string;
  private readonly totpEncryptionKey: string;
  private stripeClient: Pick<Stripe, 'customers'> | null;
  private readonly pendingLocales = new Map<string, UserLocale>();

  constructor(deps: HeadlessAuthServiceDeps = {}) {
    this.db = deps.db ?? defaultPool;
    this.emailService = deps.emailService ?? getEmailService();
    this.planJwtService = deps.planJwtService ?? getPlanJwtService();
    this.stripeClient = deps.stripeClient ?? null;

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

    const explicitTotpKey = (deps.totpEncryptionKey ?? process.env.TOTP_ENCRYPTION_KEY ?? '').trim();
    this.totpEncryptionKey = explicitTotpKey || this.otpPepper;
  }

  private async runInTransaction<T>(fn: (runner: Queryable) => Promise<T>): Promise<T> {
    const maybePool = this.db as Partial<Pool>;
    if (typeof maybePool.connect === 'function') {
      const client = await maybePool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }
    return fn(this.db);
  }

  private async syncStripeCustomerEmail(
    stripeCustomerId: string | null | undefined,
    newEmail: string
  ): Promise<void> {
    if (!stripeCustomerId) return;
    let client = this.stripeClient;
    if (!client && process.env.NODE_ENV !== 'test' && process.env.STRIPE_SECRET_KEY) {
      client = new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2023-08-16' });
      this.stripeClient = client;
    }
    if (!client) return;
    try {
      await client.customers.update(stripeCustomerId, { email: newEmail });
    } catch (err) {
      console.warn('⚠️ Failed to sync Stripe customer email:', err);
    }
  }

  private async notifySecurityEvent(
    email: string | null | undefined,
    event:
      | 'backup_email_added'
      | 'backup_email_removed'
      | 'backup_email_login'
      | 'primary_email_changed'
      | 'totp_enabled'
      | 'totp_disabled'
      | 'totp_recovery_completed',
    locale: string = 'de',
    details?: { newEmail?: string; backupEmail?: string }
  ): Promise<void> {
    if (!email || typeof this.emailService.sendSecurityNotification !== 'function') {
      return;
    }
    try {
      await this.emailService.sendSecurityNotification(email, event, locale, details);
    } catch (err) {
      console.warn(`⚠️ Failed to dispatch security notification (${event}):`, err);
    }
  }

  private hashPurposeOtpCode(
    purpose: string,
    emailNormalized: string,
    code: string,
    scopeId: string = ''
  ): string {
    return crypto
      .createHmac('sha256', this.otpPepper)
      .update(`${purpose}:${scopeId}:${emailNormalized}:${code}`, 'utf8')
      .digest('hex');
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

    const logDevOtpSkip = (reason: string) => {
      if (process.env.NODE_ENV === 'development' && process.env.DEV_LOG_OTP_CODE === 'true') {
        console.log(`⚠️  [LOCAL DEV] Kein OTP-Code gesendet für ${emailNormalized} (mode=${mode}): ${reason}`);
      }
    };

    // IP rate limit first (before account existence check)
    if (ipCount >= OTP_MAX_PER_IP_WINDOW) {
      logDevOtpSkip(`IP-Rate-Limit erreicht (${ipCount}/${OTP_MAX_PER_IP_WINDOW} in ${OTP_RATE_LIMIT_WINDOW_MINUTES} Min)`);
      return { ok: true, resendAfterSeconds: OTP_RESEND_AFTER_SECONDS };
    }

    // In login mode, only send OTP for existing StarArc accounts (primary OR verified backup email)
    // — return uniform 200 to prevent email enumeration
    if (mode === 'login') {
      const existing = await this.db.query<{ id: string }>(
        `SELECT id FROM auth_users WHERE email_normalized = $1 LIMIT 1`,
        [emailNormalized]
      );
      if (existing.rows.length > 0) {
        await this.db.query(
          `UPDATE auth_users SET locale = $2, updated_at = NOW() WHERE email_normalized = $1`,
          [emailNormalized, normalizedLocale]
        );
      } else {
        const backupMatch = await this.db.query<{ id: string; email_normalized: string }>(
          `SELECT id, email_normalized FROM auth_users WHERE backup_email_normalized = $1 AND backup_email_verified_at IS NOT NULL LIMIT 1`,
          [emailNormalized]
        );
        const backupRow = backupMatch.rows[0];
        if (!backupRow) {
          logDevOtpSkip('Kein bestehendes StarArc-Konto mit dieser E-Mail (im Login-Modus wird kein neuer Account erstellt — nutze Upgrade/Registrieren)');
          return { ok: true, resendAfterSeconds: OTP_RESEND_AFTER_SECONDS };
        }
        await this.db.query(
          `UPDATE auth_users SET locale = $2, updated_at = NOW() WHERE email_normalized = $1`,
          [backupRow.email_normalized, normalizedLocale]
        );
      }
    } else {
      this.rememberPendingLocale(emailNormalized, normalizedLocale);
      await this.db.query(
        `UPDATE auth_users SET locale = $2, updated_at = NOW() WHERE email_normalized = $1`,
        [emailNormalized, normalizedLocale]
      );
    }

    if (emailCount >= OTP_MAX_PER_EMAIL_WINDOW) {
      logDevOtpSkip(`E-Mail-Rate-Limit erreicht (${emailCount}/${OTP_MAX_PER_EMAIL_WINDOW} in ${OTP_RATE_LIMIT_WINDOW_MINUTES} Min)`);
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

    let loggedInVia: 'primary' | 'backup' = 'primary';
    let primaryEmail = emailNormalized;
    let userId: string | undefined;

    const primaryUserResult = await this.db.query<{ id: string }>(
      `SELECT id FROM auth_users WHERE email_normalized = $1 LIMIT 1`,
      [emailNormalized]
    );
    userId = primaryUserResult.rows[0]?.id;

    if (!userId) {
      // Check if submitted email is a verified backup email on an existing account
      const backupUserResult = await this.db.query<{ id: string; email_normalized: string }>(
        `SELECT id, email_normalized FROM auth_users WHERE backup_email_normalized = $1 AND backup_email_verified_at IS NOT NULL LIMIT 1`,
        [emailNormalized]
      );
      const backupUserRow = backupUserResult.rows[0];
      if (backupUserRow) {
        userId = backupUserRow.id;
        primaryEmail = backupUserRow.email_normalized;
        loggedInVia = 'backup';
        if (typeof locale === 'string' && locale.trim()) {
          await this.db.query(
            `UPDATE auth_users SET locale = $2, updated_at = NOW() WHERE email_normalized = $1`,
            [primaryEmail, resolvedLocale]
          );
        }
      } else if (mode === 'upgrade') {
        await this.db.query(
          `INSERT INTO auth_users (email_normalized, locale)
           VALUES ($1, $2)
           ON CONFLICT (email_normalized) DO UPDATE SET locale = EXCLUDED.locale, updated_at = NOW()`,
          [emailNormalized, resolvedLocale]
        );
        const createdResult = await this.db.query<{ id: string }>(
          `SELECT id FROM auth_users WHERE email_normalized = $1 LIMIT 1`,
          [emailNormalized]
        );
        userId = createdResult.rows[0]?.id;
      }
    } else if (mode === 'upgrade') {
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

    const bundle = await this.issueTokensForUser(userId);
    if (loggedInVia === 'backup') {
      await this.notifySecurityEvent(primaryEmail, 'backup_email_login', resolvedLocale);
      return {
        ...bundle,
        loggedInVia: 'backup',
        primaryEmail,
      };
    }

    return bundle;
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

  // =========================================================================
  // Login Backup & Account Security (Main/Backup Email + TOTP Authenticator)
  // =========================================================================

  private async getUserSecurityRow(userId: string): Promise<{
    id: string;
    email_normalized: string;
    backup_email_normalized: string | null;
    backup_email_verified_at: Date | string | null;
    stripe_customer_id: string | null;
    locale: UserLocale;
    totp_enabled_at: Date | string | null;
  }> {
    const res = await this.db.query<{
      id: string;
      email_normalized: string;
      backup_email_normalized: string | null;
      backup_email_verified_at: Date | string | null;
      stripe_customer_id: string | null;
      locale: UserLocale | null;
      totp_enabled_at: Date | string | null;
    }>(
      `SELECT
         u.id,
         u.email_normalized,
         u.backup_email_normalized,
         u.backup_email_verified_at,
         u.stripe_customer_id,
         u.locale,
         t.enabled_at AS totp_enabled_at
       FROM auth_users u
       LEFT JOIN auth_user_totp t ON t.user_id = u.id
       WHERE u.id = $1
       LIMIT 1`,
      [userId]
    );

    const row = res.rows[0];
    if (!row) {
      throw new HeadlessApiError(404, 'USER_NOT_FOUND', 'User account not found');
    }
    return {
      ...row,
      locale: normalizeLocale(row.locale ?? 'de'),
    };
  }

  private async assertEmailAvailable(
    emailNormalized: string,
    excludeUserId?: string,
    runner: Queryable = this.db
  ): Promise<void> {
    const conflict = await runner.query<{ id: string }>(
      `SELECT id
       FROM auth_users
       WHERE (email_normalized = $1 OR backup_email_normalized = $1)
         AND ($2::uuid IS NULL OR id <> $2::uuid)
       LIMIT 1`,
      [emailNormalized, excludeUserId ?? null]
    );
    if (conflict.rows.length > 0) {
      throw new HeadlessApiError(
        409,
        'EMAIL_ALREADY_IN_USE',
        'Diese E-Mail-Adresse wird bereits von einem anderen StarArc-Konto verwendet.'
      );
    }
  }

  private async requestEmailVerificationOtp(
    userId: string,
    rawTargetEmail: string,
    purpose: EmailVerificationPurpose,
    locale: string = 'de',
    clientIp: string = 'unknown'
  ): Promise<{ ok: true; resendAfterSeconds: number }> {
    const targetEmail = normalizeEmail(rawTargetEmail);
    if (!isValidEmail(targetEmail)) {
      throw new HeadlessApiError(400, 'INVALID_EMAIL', 'Please provide a valid email address');
    }

    const user = await this.getUserSecurityRow(userId);
    if (targetEmail === user.email_normalized) {
      throw new HeadlessApiError(
        400,
        'SAME_EMAIL',
        'Die neue E-Mail-Adresse muss sich von deiner aktuellen Haupt-E-Mail unterscheiden.'
      );
    }

    await this.assertEmailAvailable(targetEmail, userId);

    const ipHash = this.hashIp(clientIp);
    const rateCheck = await this.db.query<{ user_count: string; ip_count: string }>(
      `SELECT
         COUNT(*) FILTER (WHERE user_id = $1 AND purpose = $2)::text AS user_count,
         COUNT(*) FILTER (WHERE ip_hash = $3)::text AS ip_count
       FROM auth_email_verifications
       WHERE created_at > NOW() - ($4 * INTERVAL '1 minute')`,
      [userId, purpose, ipHash, OTP_RATE_LIMIT_WINDOW_MINUTES]
    );
    const userCount = parseInt(rateCheck.rows[0]?.user_count ?? '0', 10);
    const ipCount = parseInt(rateCheck.rows[0]?.ip_count ?? '0', 10);
    if (userCount >= OTP_MAX_PER_EMAIL_WINDOW || ipCount >= OTP_MAX_PER_IP_WINDOW) {
      throw new HeadlessApiError(
        429,
        'RATE_LIMITED',
        'Zu viele Anfragen. Bitte warte kurz und versuche es erneut.'
      );
    }

    const code = generateOtpCode();
    const codeHash = this.hashPurposeOtpCode(purpose, targetEmail, code, userId);
    const normalizedLocale = normalizeLocale(locale || user.locale);

    await this.db.query(
      `UPDATE auth_email_verifications
       SET consumed_at = NOW()
       WHERE user_id = $1 AND purpose = $2 AND consumed_at IS NULL`,
      [userId, purpose]
    );

    await this.db.query(
      `INSERT INTO auth_email_verifications
         (user_id, target_email_normalized, purpose, code_hash, expires_at, ip_hash)
       VALUES ($1, $2, $3, $4, NOW() + ($5 * INTERVAL '1 minute'), $6)`,
      [userId, targetEmail, purpose, codeHash, OTP_TTL_MINUTES, ipHash]
    );

    await this.emailService.sendOtpCode(targetEmail, code, normalizedLocale);
    return { ok: true, resendAfterSeconds: OTP_RESEND_AFTER_SECONDS };
  }

  private async verifyAndConsumeEmailVerificationOtp(
    userId: string,
    rawTargetEmail: string,
    rawCode: string,
    purpose: EmailVerificationPurpose
  ): Promise<string> {
    const targetEmail = normalizeEmail(rawTargetEmail);
    const code = rawCode.replace(/\s+/g, '').trim();

    if (!isValidEmail(targetEmail)) {
      throw new HeadlessApiError(400, 'INVALID_EMAIL', 'Please provide a valid email address');
    }
    if (!/^\d{6}$/.test(code)) {
      throw new HeadlessApiError(400, 'INVALID_OTP_FORMAT', 'Verification code must be 6 digits');
    }

    const res = await this.db.query<{
      id: string;
      code_hash: string;
      attempts: number;
    }>(
      `SELECT id, code_hash, attempts
       FROM auth_email_verifications
       WHERE user_id = $1
         AND target_email_normalized = $2
         AND purpose = $3
         AND consumed_at IS NULL
         AND expires_at > NOW()
       ORDER BY created_at DESC
       LIMIT 1`,
      [userId, targetEmail, purpose]
    );

    const row = res.rows[0];
    if (!row || row.attempts >= OTP_MAX_ATTEMPTS) {
      throw new HeadlessApiError(401, 'INVALID_OTP', 'Invalid or expired verification code');
    }

    const attemptRes = await this.db.query<{ attempts: number }>(
      `UPDATE auth_email_verifications
       SET attempts = attempts + 1
       WHERE id = $1 AND attempts < $2 AND consumed_at IS NULL
       RETURNING attempts`,
      [row.id, OTP_MAX_ATTEMPTS]
    );
    const updatedAttempts = attemptRes.rows[0]?.attempts;
    if (updatedAttempts === undefined) {
      throw new HeadlessApiError(401, 'INVALID_OTP', 'Invalid or expired verification code');
    }

    const expectedHash = this.hashPurposeOtpCode(purpose, targetEmail, code, userId);
    const expectedBuf = Buffer.from(expectedHash, 'hex');
    const actualBuf = Buffer.from(row.code_hash, 'hex');
    const isMatch =
      expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);

    if (!isMatch) {
      if (updatedAttempts >= OTP_MAX_ATTEMPTS) {
        await this.db.query(
          `UPDATE auth_email_verifications SET consumed_at = NOW() WHERE id = $1 AND consumed_at IS NULL`,
          [row.id]
        );
      }
      throw new HeadlessApiError(401, 'INVALID_OTP', 'Invalid or expired verification code');
    }

    const consumeRes = await this.db.query<{ id: string }>(
      `UPDATE auth_email_verifications
       SET consumed_at = NOW()
       WHERE id = $1 AND consumed_at IS NULL
       RETURNING id`,
      [row.id]
    );
    if (consumeRes.rows.length === 0) {
      throw new HeadlessApiError(401, 'INVALID_OTP', 'Invalid or expired verification code');
    }

    return targetEmail;
  }

  public async getSecurityStatus(userId: string): Promise<AccountSecurityStatus> {
    const row = await this.getUserSecurityRow(userId);
    return {
      primaryEmail: row.email_normalized,
      backupEmail: row.backup_email_normalized,
      backupEmailVerifiedAt: row.backup_email_verified_at
        ? new Date(row.backup_email_verified_at).toISOString()
        : null,
      totpEnabled: Boolean(row.totp_enabled_at),
      totpEnabledAt: row.totp_enabled_at ? new Date(row.totp_enabled_at).toISOString() : null,
    };
  }

  public async requestPrimaryEmailChange(
    userId: string,
    rawNewEmail: string,
    locale: string = 'de',
    clientIp: string = 'unknown'
  ): Promise<{ ok: true; resendAfterSeconds: number }> {
    return this.requestEmailVerificationOtp(
      userId,
      rawNewEmail,
      'change_primary',
      locale,
      clientIp
    );
  }

  public async verifyPrimaryEmailChange(
    userId: string,
    rawNewEmail: string,
    rawCode: string
  ): Promise<EmailChangeResult> {
    const targetEmail = await this.verifyAndConsumeEmailVerificationOtp(
      userId,
      rawNewEmail,
      rawCode,
      'change_primary'
    );

    const user = await this.getUserSecurityRow(userId);
    const oldPrimary = user.email_normalized;
    const clearBackup = user.backup_email_normalized === targetEmail;

    await this.runInTransaction(async (runner) => {
      await this.assertEmailAvailable(targetEmail, userId, runner);
      await runner.query(
        `UPDATE auth_users
         SET email_normalized = $2,
             backup_email_normalized = CASE WHEN $3 THEN NULL ELSE backup_email_normalized END,
             backup_email_verified_at = CASE WHEN $3 THEN NULL ELSE backup_email_verified_at END,
             updated_at = NOW()
         WHERE id = $1`,
        [userId, targetEmail, clearBackup]
      );
    });

    await this.syncStripeCustomerEmail(user.stripe_customer_id, targetEmail);
    await this.notifySecurityEvent(oldPrimary, 'primary_email_changed', user.locale, {
      newEmail: targetEmail,
    });
    await this.notifySecurityEvent(targetEmail, 'primary_email_changed', user.locale, {
      newEmail: targetEmail,
    });

    const tokens = await this.issueTokensForUser(userId);
    return {
      ok: true,
      primaryEmail: targetEmail,
      backupEmail: clearBackup ? null : user.backup_email_normalized,
      planToken: tokens.planToken,
      refreshToken: tokens.refreshToken,
    };
  }

  public async requestBackupEmail(
    userId: string,
    rawBackupEmail: string,
    locale: string = 'de',
    clientIp: string = 'unknown'
  ): Promise<{ ok: true; resendAfterSeconds: number }> {
    return this.requestEmailVerificationOtp(
      userId,
      rawBackupEmail,
      'add_backup',
      locale,
      clientIp
    );
  }

  public async verifyBackupEmail(
    userId: string,
    rawBackupEmail: string,
    rawCode: string
  ): Promise<AccountSecurityStatus> {
    const targetEmail = await this.verifyAndConsumeEmailVerificationOtp(
      userId,
      rawBackupEmail,
      rawCode,
      'add_backup'
    );

    const user = await this.getUserSecurityRow(userId);
    if (targetEmail === user.email_normalized) {
      throw new HeadlessApiError(
        400,
        'SAME_EMAIL',
        'Die Backup-E-Mail muss sich von deiner Haupt-E-Mail unterscheiden.'
      );
    }

    await this.runInTransaction(async (runner) => {
      await this.assertEmailAvailable(targetEmail, userId, runner);
      await runner.query(
        `UPDATE auth_users
         SET backup_email_normalized = $2,
             backup_email_verified_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [userId, targetEmail]
      );
    });

    await this.notifySecurityEvent(user.email_normalized, 'backup_email_added', user.locale, {
      backupEmail: targetEmail,
    });

    return this.getSecurityStatus(userId);
  }

  public async removeBackupEmail(userId: string): Promise<AccountSecurityStatus> {
    const user = await this.getUserSecurityRow(userId);
    await this.db.query(
      `UPDATE auth_users
       SET backup_email_normalized = NULL,
           backup_email_verified_at = NULL,
           updated_at = NOW()
       WHERE id = $1`,
      [userId]
    );

    if (user.backup_email_normalized) {
      await this.notifySecurityEvent(user.email_normalized, 'backup_email_removed', user.locale);
    }

    return this.getSecurityStatus(userId);
  }

  public async promoteBackupEmail(userId: string): Promise<EmailChangeResult> {
    const user = await this.getUserSecurityRow(userId);
    if (!user.backup_email_normalized || !user.backup_email_verified_at) {
      throw new HeadlessApiError(
        400,
        'NO_BACKUP_EMAIL',
        'Es ist keine verifizierte Backup-E-Mail hinterlegt.'
      );
    }

    const oldPrimary = user.email_normalized;
    const newPrimary = user.backup_email_normalized;

    await this.runInTransaction(async (runner) => {
      await runner.query(
        `UPDATE auth_users
         SET email_normalized = $2,
             backup_email_normalized = NULL,
             backup_email_verified_at = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [userId, newPrimary]
      );
    });

    await this.syncStripeCustomerEmail(user.stripe_customer_id, newPrimary);
    await this.notifySecurityEvent(oldPrimary, 'primary_email_changed', user.locale, {
      newEmail: newPrimary,
    });
    await this.notifySecurityEvent(newPrimary, 'primary_email_changed', user.locale, {
      newEmail: newPrimary,
    });

    const tokens = await this.issueTokensForUser(userId);
    return {
      ok: true,
      primaryEmail: newPrimary,
      backupEmail: null,
      planToken: tokens.planToken,
      refreshToken: tokens.refreshToken,
    };
  }

  public async setupTotp(userId: string): Promise<TotpSetupResult> {
    const user = await this.getUserSecurityRow(userId);
    if (user.totp_enabled_at) {
      throw new HeadlessApiError(
        409,
        'TOTP_ALREADY_ENABLED',
        'Eine Authenticator-App ist bereits aktiv. Deaktiviere sie zuerst, um sie neu einzurichten.'
      );
    }

    const manualKey = generateTotpSecret();
    const secretEncrypted = encryptTotpSecret(manualKey, this.totpEncryptionKey);
    const otpauthUri = buildTotpOtpauthUri(user.email_normalized, manualKey, TOTP_ISSUER);

    await this.db.query(
      `INSERT INTO auth_user_totp (user_id, secret_encrypted, enabled_at, last_used_step, failed_attempts, locked_until, updated_at)
       VALUES ($1, $2, NULL, 0, 0, NULL, NOW())
       ON CONFLICT (user_id) DO UPDATE
         SET secret_encrypted = EXCLUDED.secret_encrypted,
             enabled_at = NULL,
             last_used_step = 0,
             failed_attempts = 0,
             locked_until = NULL,
             updated_at = NOW()`,
      [userId, secretEncrypted]
    );

    return {
      otpauthUri,
      manualKey,
      issuer: TOTP_ISSUER,
      accountName: user.email_normalized,
    };
  }

  public async confirmTotp(userId: string, rawCode: string): Promise<TotpStatusResult> {
    const code = rawCode.replace(/\s+/g, '').trim();
    if (!/^\d{6}$/.test(code)) {
      throw new HeadlessApiError(400, 'INVALID_TOTP_FORMAT', 'Authenticator code must be 6 digits');
    }

    const user = await this.getUserSecurityRow(userId);
    const totpRes = await this.db.query<{
      secret_encrypted: string;
      enabled_at: Date | string | null;
      last_used_step: string | number;
    }>(
      `SELECT secret_encrypted, enabled_at, last_used_step
       FROM auth_user_totp
       WHERE user_id = $1
       LIMIT 1`,
      [userId]
    );
    const row = totpRes.rows[0];
    if (!row) {
      throw new HeadlessApiError(400, 'TOTP_NOT_INITIALIZED', 'Please start authenticator setup first');
    }

    const secret = decryptTotpSecret(row.secret_encrypted, this.totpEncryptionKey);
    const check = verifyTotpCode(secret, code, Number(row.last_used_step || 0));
    if (!check.valid || check.matchedStep === null) {
      throw new HeadlessApiError(401, 'INVALID_TOTP_CODE', 'Ungültiger Authenticator-Code.');
    }

    const nowIso = new Date().toISOString();
    await this.db.query(
      `UPDATE auth_user_totp
       SET enabled_at = COALESCE(enabled_at, NOW()),
           last_used_step = $2,
           failed_attempts = 0,
           locked_until = NULL,
           updated_at = NOW()
       WHERE user_id = $1`,
      [userId, check.matchedStep]
    );

    await this.notifySecurityEvent(user.email_normalized, 'totp_enabled', user.locale);
    if (user.backup_email_normalized) {
      await this.notifySecurityEvent(user.backup_email_normalized, 'totp_enabled', user.locale);
    }

    return {
      ok: true,
      totpEnabled: true,
      totpEnabledAt: row.enabled_at ? new Date(row.enabled_at).toISOString() : nowIso,
    };
  }

  public async disableTotp(userId: string, rawCode: string): Promise<TotpStatusResult> {
    const code = rawCode.replace(/\s+/g, '').trim();
    if (!/^\d{6}$/.test(code)) {
      throw new HeadlessApiError(400, 'INVALID_TOTP_FORMAT', 'Authenticator code must be 6 digits');
    }

    const user = await this.getUserSecurityRow(userId);
    const totpRes = await this.db.query<{
      secret_encrypted: string;
      enabled_at: Date | string | null;
      last_used_step: string | number;
      failed_attempts: number;
      locked_until: Date | string | null;
    }>(
      `SELECT secret_encrypted, enabled_at, last_used_step, failed_attempts, locked_until
       FROM auth_user_totp
       WHERE user_id = $1 AND enabled_at IS NOT NULL
       LIMIT 1`,
      [userId]
    );
    const row = totpRes.rows[0];
    if (!row) {
      throw new HeadlessApiError(400, 'TOTP_NOT_ENABLED', 'Authenticator app is not enabled');
    }

    if (row.locked_until && new Date(row.locked_until).getTime() > Date.now()) {
      throw new HeadlessApiError(
        429,
        'TOTP_LOCKED',
        'Zu viele Fehlversuche. Bitte warte kurz und versuche es erneut.'
      );
    }

    const secret = decryptTotpSecret(row.secret_encrypted, this.totpEncryptionKey);
    const check = verifyTotpCode(secret, code, Number(row.last_used_step || 0));
    if (!check.valid || check.matchedStep === null) {
      const nextFailed = (row.failed_attempts || 0) + 1;
      await this.db.query(
        `UPDATE auth_user_totp
         SET failed_attempts = $2,
             locked_until = CASE WHEN $2 >= $3 THEN NOW() + ($4 * INTERVAL '1 minute') ELSE locked_until END,
             updated_at = NOW()
         WHERE user_id = $1`,
        [userId, nextFailed, TOTP_MAX_FAILED_ATTEMPTS, TOTP_LOCKOUT_MINUTES]
      );
      throw new HeadlessApiError(401, 'INVALID_TOTP_CODE', 'Ungültiger Authenticator-Code.');
    }

    await this.db.query(`DELETE FROM auth_user_totp WHERE user_id = $1`, [userId]);

    await this.notifySecurityEvent(user.email_normalized, 'totp_disabled', user.locale);
    if (user.backup_email_normalized) {
      await this.notifySecurityEvent(user.backup_email_normalized, 'totp_disabled', user.locale);
    }

    return {
      ok: true,
      totpEnabled: false,
      totpEnabledAt: null,
    };
  }

  public async startTotpRecovery(
    rawAccountEmail: string,
    rawTotpCode: string,
    rawNewEmail: string,
    locale: string = 'de'
  ): Promise<TotpRecoveryStartResult> {
    const accountEmail = normalizeEmail(rawAccountEmail);
    const newEmail = normalizeEmail(rawNewEmail);
    const code = rawTotpCode.replace(/\s+/g, '').trim();

    if (!isValidEmail(accountEmail) || !isValidEmail(newEmail)) {
      throw new HeadlessApiError(400, 'INVALID_EMAIL', 'Please provide valid email addresses');
    }
    if (accountEmail === newEmail) {
      throw new HeadlessApiError(
        400,
        'SAME_EMAIL',
        'Die neue E-Mail-Adresse muss sich von der bisherigen unterscheiden.'
      );
    }
    if (!/^\d{6}$/.test(code)) {
      throw new HeadlessApiError(400, 'INVALID_TOTP_FORMAT', 'Authenticator code must be 6 digits');
    }

    const genericError = new HeadlessApiError(
      401,
      'RECOVERY_VERIFICATION_FAILED',
      'Konto oder Authenticator-Code konnten nicht verifiziert werden.'
    );

    const lookupRes = await this.db.query<{
      user_id: string;
      email_normalized: string;
      locale: UserLocale | null;
      secret_encrypted: string | null;
      enabled_at: Date | string | null;
      last_used_step: string | number | null;
      failed_attempts: number | null;
      locked_until: Date | string | null;
    }>(
      `SELECT
         u.id AS user_id,
         u.email_normalized,
         u.locale,
         t.secret_encrypted,
         t.enabled_at,
         t.last_used_step,
         t.failed_attempts,
         t.locked_until
       FROM auth_users u
       LEFT JOIN auth_user_totp t ON t.user_id = u.id
       WHERE u.email_normalized = $1
       LIMIT 1`,
      [accountEmail]
    );

    const row = lookupRes.rows[0];
    if (!row || !row.secret_encrypted || !row.enabled_at) {
      throw genericError;
    }

    if (row.locked_until && new Date(row.locked_until).getTime() > Date.now()) {
      throw new HeadlessApiError(
        429,
        'TOTP_LOCKED',
        'Zu viele Fehlversuche. Bitte warte kurz und versuche es erneut.'
      );
    }

    const secret = decryptTotpSecret(row.secret_encrypted, this.totpEncryptionKey);
    const check = verifyTotpCode(secret, code, Number(row.last_used_step || 0));
    if (!check.valid || check.matchedStep === null) {
      const nextFailed = (row.failed_attempts || 0) + 1;
      await this.db.query(
        `UPDATE auth_user_totp
         SET failed_attempts = $2,
             locked_until = CASE WHEN $2 >= $3 THEN NOW() + ($4 * INTERVAL '1 minute') ELSE locked_until END,
             updated_at = NOW()
         WHERE user_id = $1`,
        [row.user_id, nextFailed, TOTP_MAX_FAILED_ATTEMPTS, TOTP_LOCKOUT_MINUTES]
      );
      throw genericError;
    }

    // Check target newEmail availability before issuing recovery session
    await this.assertEmailAvailable(newEmail, row.user_id);

    // Record consumed TOTP step & reset lockout counters
    await this.db.query(
      `UPDATE auth_user_totp
       SET last_used_step = $2,
           failed_attempts = 0,
           locked_until = NULL,
           updated_at = NOW()
       WHERE user_id = $1`,
      [row.user_id, check.matchedStep]
    );

    const recoveryToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashOpaqueToken(recoveryToken);
    const otpCode = generateOtpCode();
    const otpHash = this.hashPurposeOtpCode('totp_recovery', newEmail, otpCode, row.user_id);

    // Invalidate any prior unused recovery sessions for this user
    await this.db.query(
      `UPDATE auth_totp_recovery_sessions
       SET used_at = NOW()
       WHERE user_id = $1 AND used_at IS NULL`,
      [row.user_id]
    );

    await this.db.query(
      `INSERT INTO auth_totp_recovery_sessions
         (user_id, new_email_normalized, token_hash, otp_hash, expires_at)
       VALUES ($1, $2, $3, $4, NOW() + ($5 * INTERVAL '1 minute'))`,
      [row.user_id, newEmail, tokenHash, otpHash, TOTP_RECOVERY_TTL_MINUTES]
    );

    await this.emailService.sendOtpCode(newEmail, otpCode, normalizeLocale(locale || row.locale || 'de'));

    return {
      ok: true,
      recoveryToken,
      newEmail,
      resendAfterSeconds: OTP_RESEND_AFTER_SECONDS,
    };
  }

  public async completeTotpRecovery(
    rawRecoveryToken: string,
    rawCode: string
  ): Promise<AuthTokenBundle> {
    const recoveryToken = typeof rawRecoveryToken === 'string' ? rawRecoveryToken.trim() : '';
    const code = rawCode.replace(/\s+/g, '').trim();

    if (!recoveryToken) {
      throw new HeadlessApiError(400, 'MISSING_RECOVERY_TOKEN', 'Recovery token is required');
    }
    if (!/^\d{6}$/.test(code)) {
      throw new HeadlessApiError(400, 'INVALID_OTP_FORMAT', 'Verification code must be 6 digits');
    }

    const tokenHash = hashOpaqueToken(recoveryToken);
    const sessionRes = await this.db.query<{
      id: string;
      user_id: string;
      new_email_normalized: string;
      otp_hash: string;
      attempts: number;
    }>(
      `SELECT id, user_id, new_email_normalized, otp_hash, attempts
       FROM auth_totp_recovery_sessions
       WHERE token_hash = $1
         AND used_at IS NULL
         AND expires_at > NOW()
       LIMIT 1`,
      [tokenHash]
    );

    const session = sessionRes.rows[0];
    if (!session || session.attempts >= OTP_MAX_ATTEMPTS) {
      throw new HeadlessApiError(401, 'INVALID_RECOVERY_SESSION', 'Invalid or expired recovery session');
    }

    const attemptRes = await this.db.query<{ attempts: number }>(
      `UPDATE auth_totp_recovery_sessions
       SET attempts = attempts + 1
       WHERE id = $1 AND attempts < $2 AND used_at IS NULL
       RETURNING attempts`,
      [session.id, OTP_MAX_ATTEMPTS]
    );
    const updatedAttempts = attemptRes.rows[0]?.attempts;
    if (updatedAttempts === undefined) {
      throw new HeadlessApiError(401, 'INVALID_RECOVERY_SESSION', 'Invalid or expired recovery session');
    }

    const expectedHash = this.hashPurposeOtpCode(
      'totp_recovery',
      session.new_email_normalized,
      code,
      session.user_id
    );
    const expectedBuf = Buffer.from(expectedHash, 'hex');
    const actualBuf = Buffer.from(session.otp_hash, 'hex');
    const isMatch =
      expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf);

    if (!isMatch) {
      if (updatedAttempts >= OTP_MAX_ATTEMPTS) {
        await this.db.query(
          `UPDATE auth_totp_recovery_sessions SET used_at = NOW() WHERE id = $1 AND used_at IS NULL`,
          [session.id]
        );
      }
      throw new HeadlessApiError(401, 'INVALID_OTP', 'Invalid or expired verification code');
    }

    const user = await this.getUserSecurityRow(session.user_id);
    const oldPrimary = user.email_normalized;
    const newPrimary = session.new_email_normalized;
    const clearBackup = user.backup_email_normalized === newPrimary;

    await this.runInTransaction(async (runner) => {
      const consumeRes = await runner.query<{ id: string }>(
        `UPDATE auth_totp_recovery_sessions
         SET used_at = NOW()
         WHERE id = $1 AND used_at IS NULL
         RETURNING id`,
        [session.id]
      );
      if (consumeRes.rows.length === 0) {
        throw new HeadlessApiError(401, 'INVALID_RECOVERY_SESSION', 'Invalid or expired recovery session');
      }

      await this.assertEmailAvailable(newPrimary, session.user_id, runner);

      await runner.query(
        `UPDATE auth_users
         SET email_normalized = $2,
             backup_email_normalized = CASE WHEN $3 THEN NULL ELSE backup_email_normalized END,
             backup_email_verified_at = CASE WHEN $3 THEN NULL ELSE backup_email_verified_at END,
             updated_at = NOW()
         WHERE id = $1`,
        [session.user_id, newPrimary, clearBackup]
      );

      // Revoke ALL existing refresh tokens so compromised/old devices cannot silently renew
      await runner.query(
        `UPDATE auth_refresh_tokens
         SET revoked_at = NOW()
         WHERE user_id = $1 AND revoked_at IS NULL`,
        [session.user_id]
      );
    });

    await this.syncStripeCustomerEmail(user.stripe_customer_id, newPrimary);
    await this.notifySecurityEvent(oldPrimary, 'totp_recovery_completed', user.locale, {
      newEmail: newPrimary,
    });
    if (user.backup_email_normalized && !clearBackup) {
      await this.notifySecurityEvent(
        user.backup_email_normalized,
        'totp_recovery_completed',
        user.locale,
        { newEmail: newPrimary }
      );
    }
    await this.notifySecurityEvent(newPrimary, 'totp_recovery_completed', user.locale, {
      newEmail: newPrimary,
    });

    const bundle = await this.issueTokensForUser(session.user_id);
    return {
      ...bundle,
      primaryEmail: newPrimary,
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
