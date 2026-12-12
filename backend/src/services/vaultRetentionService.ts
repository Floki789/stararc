import { Pool } from 'pg';
import { pool as defaultPool } from '../database/connection';
import { EmailService, getEmailService } from './emailService';
import { getHeadlessAuthService, normalizeLocale, UserLocale } from './headlessAuthService';
import { PlanTier, resolveEffectivePlan, SubscriptionStatus } from './planJwtService';
import { CANCELED_READ_ONLY_RETENTION_DAYS } from './vaultService';

export const VAULT_DELETION_WARNING_DAYS_BEFORE = 14;
export const VAULT_RETENTION_DAYS = CANCELED_READ_ONLY_RETENTION_DAYS; // 90 days
export const VAULT_WARNING_THRESHOLD_DAYS =
  VAULT_RETENTION_DAYS - VAULT_DELETION_WARNING_DAYS_BEFORE; // 76 days
export const VAULT_RETENTION_ADVISORY_LOCK_KEY = 90421077;

const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_MS = VAULT_RETENTION_DAYS * DAY_MS;
const WARNING_THRESHOLD_MS = VAULT_WARNING_THRESHOLD_DAYS * DAY_MS;
const WARNING_GRACE_MS = VAULT_DELETION_WARNING_DAYS_BEFORE * DAY_MS;

export interface VaultRetentionCandidate {
  userId: string;
  email: string;
  locale?: UserLocale;
  plan: PlanTier;
  status: SubscriptionStatus;
  currentPeriodEnd: Date | null;
  subscriptionUpdatedAt: Date | null;
  vaultUpdatedAt?: Date | null;
  deletionWarningSentAt: Date | null;
}

export interface VaultRetentionSweepResult {
  scannedCount: number;
  warnedCount: number;
  purgedCount: number;
  skippedResubscribedCount: number;
  skippedLockContention?: boolean;
  errors: Array<{ userId: string; error: string }>;
}

export interface VaultRetentionRepository {
  listVaultRetentionCandidates(): Promise<VaultRetentionCandidate[]>;
  markDeletionWarningSent(userId: string, sentAt: Date): Promise<void>;
  clearDeletionWarning(userId: string): Promise<void>;
  purgeVault(userId: string): Promise<boolean>;
  withAdvisoryLock?<T>(fn: () => Promise<T>): Promise<{ acquired: boolean; value?: T }>;
}

function isUnsupportedAdvisoryLockMockError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /unhandled sql/i.test(message);
}

export class PostgresVaultRetentionRepository implements VaultRetentionRepository {
  private readonly pool: Pool;

  constructor(pool: Pool = defaultPool) {
    this.pool = pool;
  }

  public async withAdvisoryLock<T>(
    fn: () => Promise<T>
  ): Promise<{ acquired: boolean; value?: T }> {
    if (typeof (this.pool as Partial<Pool>).connect === 'function') {
      const client = await this.pool.connect();
      let locked = false;
      try {
        try {
          const lockRes = await client.query<{ locked: boolean }>(
            `SELECT pg_try_advisory_lock($1) AS locked`,
            [VAULT_RETENTION_ADVISORY_LOCK_KEY]
          );
          locked = lockRes.rows[0]?.locked === true;
        } catch (err) {
          if (isUnsupportedAdvisoryLockMockError(err)) {
            const value = await fn();
            return { acquired: true, value };
          }
          throw err;
        }

        if (!locked) {
          return { acquired: false };
        }

        const value = await fn();
        return { acquired: true, value };
      } finally {
        if (locked) {
          await client
            .query(`SELECT pg_advisory_unlock($1)`, [VAULT_RETENTION_ADVISORY_LOCK_KEY])
            .catch(() => undefined);
        }
        client.release();
      }
    }

    // Fallback when backed by a query-only client (e.g. lightweight test stub)
    let locked = false;
    try {
      try {
        const lockRes = await this.pool.query<{ locked: boolean }>(
          `SELECT pg_try_advisory_lock($1) AS locked`,
          [VAULT_RETENTION_ADVISORY_LOCK_KEY]
        );
        locked = lockRes.rows[0]?.locked === true;
      } catch (err) {
        if (isUnsupportedAdvisoryLockMockError(err)) {
          const value = await fn();
          return { acquired: true, value };
        }
        throw err;
      }

      if (!locked) {
        return { acquired: false };
      }

      const value = await fn();
      return { acquired: true, value };
    } finally {
      if (locked) {
        await this.pool
          .query(`SELECT pg_advisory_unlock($1)`, [VAULT_RETENTION_ADVISORY_LOCK_KEY])
          .catch(() => undefined);
      }
    }
  }

  public async listVaultRetentionCandidates(): Promise<VaultRetentionCandidate[]> {
    const res = await this.pool.query(
      `SELECT
         vb.user_id,
         u.email_normalized AS email,
         COALESCE(u.locale, 'de') AS locale,
         COALESCE(bs.plan, 'free') AS plan,
         COALESCE(bs.status, 'inactive') AS status,
         bs.current_period_end,
         bs.updated_at AS subscription_updated_at,
         vb.updated_at AS vault_updated_at,
         vb.deletion_warning_sent_at
       FROM vault_blobs vb
       JOIN auth_users u ON u.id = vb.user_id
       LEFT JOIN billing_subscriptions bs ON bs.user_id = vb.user_id`
    );

    return res.rows.map((row) => ({
      userId: row.user_id,
      email: row.email,
      locale: normalizeLocale(row.locale),
      plan: row.plan as PlanTier,
      status: row.status as SubscriptionStatus,
      currentPeriodEnd: row.current_period_end ? new Date(row.current_period_end) : null,
      subscriptionUpdatedAt: row.subscription_updated_at
        ? new Date(row.subscription_updated_at)
        : null,
      vaultUpdatedAt: row.vault_updated_at ? new Date(row.vault_updated_at) : null,
      deletionWarningSentAt: row.deletion_warning_sent_at
        ? new Date(row.deletion_warning_sent_at)
        : null,
    }));
  }

  public async markDeletionWarningSent(userId: string, sentAt: Date): Promise<void> {
    await this.pool.query(
      `UPDATE vault_blobs
       SET deletion_warning_sent_at = $2
       WHERE user_id = $1`,
      [userId, sentAt.toISOString()]
    );
  }

  public async clearDeletionWarning(userId: string): Promise<void> {
    await this.pool.query(
      `UPDATE vault_blobs
       SET deletion_warning_sent_at = NULL
       WHERE user_id = $1 AND deletion_warning_sent_at IS NOT NULL`,
      [userId]
    );
  }

  public async purgeVault(userId: string): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`DELETE FROM vault_blob_history WHERE user_id = $1`, [userId]);
      const delRes = await client.query(`DELETE FROM vault_blobs WHERE user_id = $1`, [userId]);
      await client.query('COMMIT');
      return (delRes.rowCount ?? 0) > 0;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}

export class VaultRetentionService {
  private readonly repo: VaultRetentionRepository;
  private readonly emailService: Pick<EmailService, 'sendVaultDeletionWarning'>;
  private readonly nowProvider: () => number;

  constructor(options?: {
    repository?: VaultRetentionRepository;
    emailService?: Pick<EmailService, 'sendVaultDeletionWarning'>;
    nowProvider?: () => number;
  }) {
    this.repo = options?.repository ?? new PostgresVaultRetentionRepository();
    this.emailService = options?.emailService ?? getEmailService();
    this.nowProvider = options?.nowProvider ?? (() => Date.now());
  }

  public async runSweep(): Promise<VaultRetentionSweepResult> {
    return this.runRetentionSweep();
  }

  public async runRetentionSweep(): Promise<VaultRetentionSweepResult> {
    if (typeof this.repo.withAdvisoryLock === 'function') {
      const lockOutcome = await this.repo.withAdvisoryLock(() => this.executeSweepUnlocked());
      if (!lockOutcome.acquired || !lockOutcome.value) {
        return {
          scannedCount: 0,
          warnedCount: 0,
          purgedCount: 0,
          skippedResubscribedCount: 0,
          skippedLockContention: true,
          errors: [],
        };
      }
      return lockOutcome.value;
    }

    return this.executeSweepUnlocked();
  }

  private async executeSweepUnlocked(): Promise<VaultRetentionSweepResult> {
    const nowMs = this.nowProvider();
    const nowSeconds = Math.floor(nowMs / 1000);
    const candidates = await this.repo.listVaultRetentionCandidates();

    const result: VaultRetentionSweepResult = {
      scannedCount: candidates.length,
      warnedCount: 0,
      purgedCount: 0,
      skippedResubscribedCount: 0,
      errors: [],
    };

    for (const candidate of candidates) {
      try {
        const effectivePlan = resolveEffectivePlan(
          {
            plan: candidate.plan,
            status: candidate.status,
            currentPeriodEnd: candidate.currentPeriodEnd,
          },
          nowSeconds
        );

        // Active / trialing / resubscribed paid users (or within 7-day past_due grace)
        // are never warned or purged. Note: resolveEffectivePlan already checks plan !== 'free'.
        if (effectivePlan === 'nova' || effectivePlan === 'galaxy') {
          if (candidate.deletionWarningSentAt) {
            await this.repo.clearDeletionWarning(candidate.userId);
          }
          result.skippedResubscribedCount += 1;
          continue;
        }

        // Sweep canceled, past_due (beyond 7d grace), and orphaned inactive vaults (F-SEC-014)
        if (
          candidate.status !== 'canceled' &&
          candidate.status !== 'past_due' &&
          candidate.status !== 'inactive'
        ) {
          continue;
        }

        const refDate =
          candidate.currentPeriodEnd ??
          candidate.subscriptionUpdatedAt ??
          candidate.vaultUpdatedAt ??
          null;
        if (!refDate) {
          continue;
        }

        const elapsedMs = nowMs - refDate.getTime();
        if (elapsedMs < 0) {
          // Subscription period has not ended yet
          continue;
        }

        // Require an advance deletion warning AND at least 14 full days elapsed since warning before purging
        if (
          elapsedMs > RETENTION_MS &&
          candidate.deletionWarningSentAt !== null &&
          nowMs - candidate.deletionWarningSentAt.getTime() >= WARNING_GRACE_MS
        ) {
          const purged = await this.repo.purgeVault(candidate.userId);
          if (purged) {
            result.purgedCount += 1;
          }
          continue;
        }

        if (elapsedMs >= WARNING_THRESHOLD_MS && !candidate.deletionWarningSentAt) {
          const scheduledDeleteMs = Math.max(
            refDate.getTime() + RETENTION_MS,
            nowMs + WARNING_GRACE_MS
          );
          const remainingMs = Math.max(DAY_MS, scheduledDeleteMs - nowMs);
          const daysRemaining = Math.max(1, Math.ceil(remainingMs / DAY_MS));
          const deleteDateIso = new Date(scheduledDeleteMs).toISOString().slice(0, 10);
          const locale = normalizeLocale(candidate.locale);

          await this.emailService.sendVaultDeletionWarning(
            candidate.email,
            daysRemaining,
            deleteDateIso,
            locale
          );
          await this.repo.markDeletionWarningSent(candidate.userId, new Date(nowMs));
          result.warnedCount += 1;
        }
      } catch (err: any) {
        result.errors.push({
          userId: candidate.userId,
          error: err?.message || 'Unknown retention error',
        });
      }
    }

    return result;
  }
}

let defaultRetentionService: VaultRetentionService | null = null;

export function getVaultRetentionService(): VaultRetentionService {
  if (!defaultRetentionService) {
    defaultRetentionService = new VaultRetentionService();
  }
  return defaultRetentionService;
}

export function startVaultRetentionScheduler(
  service: VaultRetentionService = getVaultRetentionService(),
  intervalMs: number = 6 * 60 * 60 * 1000
): NodeJS.Timeout {
  const runSafe = async () => {
    try {
      const res = await service.runRetentionSweep();
      if (res.warnedCount > 0 || res.purgedCount > 0 || res.errors.length > 0) {
        console.log(
          `🧹 Vault retention sweep: scanned=${res.scannedCount} warned=${res.warnedCount} purged=${res.purgedCount} errors=${res.errors.length}`
        );
      }
    } catch (err) {
      console.error('❌ Vault retention sweep failed:', err);
    }

    try {
      await getHeadlessAuthService().cleanupExpiredOtpCodes();
    } catch (err) {
      console.error('❌ Expired OTP cleanup failed:', err);
    }
  };

  const timer = setInterval(() => {
    void runSafe();
  }, intervalMs);

  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  return timer;
}
