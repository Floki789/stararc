import crypto from 'crypto';
import jwt from 'jsonwebtoken';

export type PlanTier = 'free' | 'nova' | 'galaxy';
export type SubscriptionStatus = 'inactive' | 'active' | 'trialing' | 'past_due' | 'canceled';

export interface SubscriptionSnapshot {
  plan: PlanTier;
  status: SubscriptionStatus;
  currentPeriodEnd: Date | number | null;
  cancelAtPeriodEnd?: boolean;
}

export interface PlanJwtPayload {
  iss: 'stararc';
  aud: 'spaceship';
  sub: string;
  plan: PlanTier;
  status: SubscriptionStatus;
  currentPeriodEnd: number | null;
  entitlements: string[];
  iat: number;
  exp: number;
}

const PLAN_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days offline grace
const PAST_DUE_GRACE_SECONDS = 7 * 24 * 60 * 60; // 7 days Stripe payment retry grace
const DEFAULT_KID = 'stararc-2026-v1';

const PLAN_ENTITLEMENTS: Record<PlanTier, string[]> = {
  free: [],
  nova: ['byo_sync', 'encrypted_backup', 'mortgages', 'document_scanner'],
  galaxy: [
    'byo_sync',
    'encrypted_backup',
    'mortgages',
    'document_scanner',
    'unlimited_family',
    'unlimited_portfolio',
    'unlimited_securities',
    'priority_support',
  ],
};

function normalizePem(raw: string): string {
  return raw.trim().replace(/\\n/g, '\n');
}

function toUnixSeconds(value: Date | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Support both Unix seconds and milliseconds
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  return null;
}

export function resolveEffectivePlan(
  snapshot: SubscriptionSnapshot,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): PlanTier {
  const { plan, status } = snapshot;
  if (plan === 'free') return 'free';

  if (status === 'active' || status === 'trialing') {
    return plan;
  }

  if (status === 'past_due') {
    const periodEnd = toUnixSeconds(snapshot.currentPeriodEnd);
    if (periodEnd !== null && periodEnd + PAST_DUE_GRACE_SECONDS > nowSeconds) {
      return plan;
    }
    return 'free';
  }

  return 'free';
}

export function getEntitlementsForPlan(plan: PlanTier): string[] {
  return [...PLAN_ENTITLEMENTS[plan]];
}

export class PlanJwtService {
  private readonly privateKeyPem: string | null;
  private readonly publicKeyPem: string | null;
  private readonly kid: string;

  constructor(options?: { privateKeyPem?: string; publicKeyPem?: string; kid?: string }) {
    const rawPriv = options?.privateKeyPem ?? process.env.STARARC_JWT_PRIVATE_KEY ?? '';
    // If a custom privateKeyPem is explicitly injected without publicKeyPem, derive from it
    // instead of mixing in process.env.STARARC_JWT_PUBLIC_KEY.
    const rawPub =
      options?.publicKeyPem ??
      (options?.privateKeyPem ? '' : process.env.STARARC_JWT_PUBLIC_KEY ?? '');

    this.privateKeyPem = rawPriv ? normalizePem(rawPriv) : null;
    if (rawPub) {
      this.publicKeyPem = normalizePem(rawPub);
    } else if (this.privateKeyPem) {
      const pubKey = crypto.createPublicKey(this.privateKeyPem);
      this.publicKeyPem = pubKey.export({ type: 'spki', format: 'pem' }).toString();
    } else {
      this.publicKeyPem = null;
    }

    this.kid = options?.kid ?? process.env.STARARC_JWT_KID ?? DEFAULT_KID;
  }

  public getPublicKeyPem(): string {
    if (!this.publicKeyPem) {
      throw new Error('STARARC_JWT_PRIVATE_KEY or STARARC_JWT_PUBLIC_KEY is not configured');
    }
    return this.publicKeyPem;
  }

  public signPlanToken(
    userId: string,
    snapshot: SubscriptionSnapshot,
    nowSeconds: number = Math.floor(Date.now() / 1000)
  ): { token: string; payload: PlanJwtPayload } {
    if (!this.privateKeyPem) {
      throw new Error('STARARC_JWT_PRIVATE_KEY is not configured');
    }

    const effectivePlan = resolveEffectivePlan(snapshot, nowSeconds);
    const currentPeriodEnd = toUnixSeconds(snapshot.currentPeriodEnd);

    const payload: PlanJwtPayload = {
      iss: 'stararc',
      aud: 'spaceship',
      sub: userId,
      plan: effectivePlan,
      status: snapshot.status,
      currentPeriodEnd,
      entitlements: getEntitlementsForPlan(effectivePlan),
      iat: nowSeconds,
      exp: nowSeconds + PLAN_TOKEN_TTL_SECONDS,
    };

    const token = jwt.sign(payload, this.privateKeyPem, {
      algorithm: 'ES256',
      keyid: this.kid,
    });

    return { token, payload };
  }

  public verifyPlanToken(token: string): PlanJwtPayload {
    const publicKey = this.getPublicKeyPem();
    const decoded = jwt.verify(token, publicKey, {
      algorithms: ['ES256'],
      issuer: 'stararc',
      audience: 'spaceship',
    });

    if (typeof decoded !== 'object' || decoded === null) {
      throw new Error('Invalid plan token payload');
    }

    const payload = decoded as Partial<PlanJwtPayload>;
    if (
      typeof payload.sub !== 'string' ||
      !payload.sub ||
      (payload.plan !== 'free' && payload.plan !== 'nova' && payload.plan !== 'galaxy') ||
      typeof payload.iat !== 'number' ||
      typeof payload.exp !== 'number'
    ) {
      throw new Error('Malformed plan token claims');
    }

    return payload as PlanJwtPayload;
  }
}

let defaultInstance: PlanJwtService | null = null;

export function getPlanJwtService(): PlanJwtService {
  if (!defaultInstance) {
    defaultInstance = new PlanJwtService();
  }
  return defaultInstance;
}
