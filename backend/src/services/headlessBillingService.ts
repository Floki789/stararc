import Stripe from 'stripe';
import { Pool } from 'pg';
import { pool as defaultPool } from '../database/connection';
import { isAllowedReturnUrl } from '../utils/allowedOrigins';
import {
  AuthTokenBundle,
  getHeadlessAuthService,
  HeadlessApiError,
  HeadlessAuthService,
  Queryable,
} from './headlessAuthService';
import { PlanTier, SubscriptionStatus } from './planJwtService';

export type PaidPlanTier = 'nova' | 'galaxy';

const DEFAULT_PRICE_IDS: Record<PaidPlanTier, string> = {
  nova: 'price_1SjH6VD1Ykg9qG9I1rm5STKQ',
  galaxy: 'price_1SjHEeD1Ykg9qG9IPRUpYYfO',
};

export function getStripePriceIdForPlan(plan: PaidPlanTier): string {
  if (plan === 'nova') {
    return process.env.STRIPE_PRICE_NOVA_YEARLY || DEFAULT_PRICE_IDS.nova;
  }
  return process.env.STRIPE_PRICE_GALAXY_YEARLY || DEFAULT_PRICE_IDS.galaxy;
}

export function mapStripePriceIdToPlan(priceId: string | null | undefined): PlanTier | null {
  if (!priceId) return null;
  if (priceId === getStripePriceIdForPlan('nova') || priceId === process.env.STRIPE_NOVA_LAUNCH_PRICE_ID) {
    return 'nova';
  }
  if (priceId === getStripePriceIdForPlan('galaxy') || priceId === process.env.STRIPE_GALAXY_LAUNCH_PRICE_ID) {
    return 'galaxy';
  }
  return null;
}

export function normalizePlanMetadata(raw: string | null | undefined): PlanTier | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  if (lower === 'nova' || lower === 'galaxy' || lower === 'free') {
    return lower;
  }
  return null;
}

export function mapStripeSubscriptionStatus(
  stripeStatus: Stripe.Subscription.Status | string
): SubscriptionStatus {
  switch (stripeStatus) {
    case 'active':
      return 'active';
    case 'trialing':
      return 'trialing';
    case 'past_due':
    case 'unpaid':
      return 'past_due';
    case 'canceled':
    case 'incomplete_expired':
      return 'canceled';
    default:
      return 'inactive';
  }
}

function appendSessionIdPlaceholder(successUrl: string): string {
  if (successUrl.includes('{CHECKOUT_SESSION_ID}')) {
    return successUrl;
  }
  const separator = successUrl.includes('?') ? '&' : '?';
  return `${successUrl}${separator}session_id={CHECKOUT_SESSION_ID}`;
}

export interface HeadlessBillingServiceDeps {
  db?: Queryable | Pool;
  stripeClient?: Stripe;
  authService?: Pick<HeadlessAuthService, 'issueTokensForUser'>;
  webhookSecret?: string;
}

export class HeadlessBillingService {
  private readonly db: Queryable;
  private stripeClient: Stripe | null;
  private readonly authService: Pick<HeadlessAuthService, 'issueTokensForUser'>;
  private readonly webhookSecretOverride: string | undefined;

  constructor(deps: HeadlessBillingServiceDeps = {}) {
    this.db = deps.db ?? defaultPool;
    this.stripeClient = deps.stripeClient ?? null;
    this.authService = deps.authService ?? getHeadlessAuthService();
    this.webhookSecretOverride = deps.webhookSecret;
  }

  private getStripe(): Stripe {
    if (!this.stripeClient) {
      const secretKey = process.env.STRIPE_SECRET_KEY;
      if (!secretKey) {
        throw new HeadlessApiError(500, 'STRIPE_NOT_CONFIGURED', 'Stripe secret key is not configured');
      }
      this.stripeClient = new Stripe(secretKey, {
        apiVersion: '2023-08-16',
      });
    }
    return this.stripeClient;
  }

  private getWebhookSecret(): string {
    const secret = this.webhookSecretOverride ?? process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) {
      throw new HeadlessApiError(500, 'STRIPE_WEBHOOK_NOT_CONFIGURED', 'Stripe webhook secret is not configured');
    }
    return secret;
  }

  public async createCheckoutSession(
    userId: string,
    plan: string,
    successUrl: string,
    cancelUrl: string,
    locale: string = 'de'
  ): Promise<{ checkoutUrl: string; sessionId: string }> {
    if (plan !== 'nova' && plan !== 'galaxy') {
      throw new HeadlessApiError(400, 'INVALID_PLAN', 'Plan must be "nova" or "galaxy"');
    }

    if (!isAllowedReturnUrl(successUrl) || !isAllowedReturnUrl(cancelUrl)) {
      throw new HeadlessApiError(400, 'INVALID_REDIRECT_URL', 'successUrl and cancelUrl must match an allowed origin');
    }

    const userResult = await this.db.query<{
      id: string;
      email_normalized: string;
      stripe_customer_id: string | null;
    }>(
      `SELECT id, email_normalized, stripe_customer_id
       FROM auth_users
       WHERE id = $1`,
      [userId]
    );

    const user = userResult.rows[0];
    if (!user) {
      throw new HeadlessApiError(404, 'USER_NOT_FOUND', 'User account not found');
    }

    const stripe = this.getStripe();
    let customerId = user.stripe_customer_id;

    if (!customerId) {
      const customer = await stripe.customers.create({
        email: user.email_normalized,
        metadata: {
          stararc_user_id: user.id,
          source: 'stararc-headless',
        },
      });
      customerId = customer.id;

      await this.db.query(
        `UPDATE auth_users
         SET stripe_customer_id = $1, updated_at = NOW()
         WHERE id = $2`,
        [customerId, user.id]
      );
    }

    const priceId = getStripePriceIdForPlan(plan);
    const resolvedSuccessUrl = appendSessionIdPlaceholder(successUrl);

    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      mode: 'subscription',
      payment_method_types: ['card'],
      line_items: [
        {
          price: priceId,
          quantity: 1,
        },
      ],
      success_url: resolvedSuccessUrl,
      cancel_url: cancelUrl,
      locale: locale.toLowerCase().startsWith('en') ? 'en' : 'de',
      allow_promotion_codes: true,
      metadata: {
        stararc_user_id: user.id,
        plan,
      },
      subscription_data: {
        metadata: {
          stararc_user_id: user.id,
          plan,
          source: 'stararc-headless',
        },
      },
    });

    if (!session.url) {
      throw new HeadlessApiError(502, 'STRIPE_SESSION_NO_URL', 'Stripe did not return a checkout URL');
    }

    return {
      checkoutUrl: session.url,
      sessionId: session.id,
    };
  }

  public async confirmCheckoutSession(userId: string, sessionId: string): Promise<AuthTokenBundle> {
    const trimmedSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!trimmedSessionId || !trimmedSessionId.startsWith('cs_')) {
      throw new HeadlessApiError(400, 'INVALID_SESSION_ID', 'Valid Stripe checkout sessionId is required');
    }

    const stripe = this.getStripe();
    const session = await stripe.checkout.sessions.retrieve(trimmedSessionId, {
      expand: ['subscription'],
    });

    if (session.metadata?.stararc_user_id !== userId) {
      throw new HeadlessApiError(403, 'SESSION_OWNER_MISMATCH', 'Checkout session does not belong to this user');
    }

    const isPaid =
      session.payment_status === 'paid' ||
      (session.status === 'complete' && session.payment_status === 'no_payment_required');

    if (session.status !== 'complete' || !isPaid) {
      throw new HeadlessApiError(409, 'PAYMENT_NOT_COMPLETED', 'Checkout session payment is not completed');
    }

    await this.syncFromCheckoutSession(userId, session);

    return this.authService.issueTokensForUser(userId);
  }

  public async createBillingPortalSession(
    userId: string,
    returnUrl: string
  ): Promise<{ portalUrl: string }> {
    if (!isAllowedReturnUrl(returnUrl)) {
      throw new HeadlessApiError(400, 'INVALID_REDIRECT_URL', 'returnUrl must match an allowed origin');
    }

    const userResult = await this.db.query<{ stripe_customer_id: string | null }>(
      `SELECT stripe_customer_id FROM auth_users WHERE id = $1`,
      [userId]
    );

    const customerId = userResult.rows[0]?.stripe_customer_id;
    if (!customerId) {
      throw new HeadlessApiError(404, 'NO_BILLING_ACCOUNT', 'No Stripe billing account found for this user');
    }

    const stripe = this.getStripe();
    const portalSession = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: returnUrl,
    });

    return { portalUrl: portalSession.url };
  }

  public async handleStripeWebhook(
    rawBody: Buffer | string,
    signature: string | undefined
  ): Promise<{ received: true; duplicate?: boolean; eventType: string }> {
    if (!signature) {
      throw new HeadlessApiError(400, 'MISSING_STRIPE_SIGNATURE', 'Missing stripe-signature header');
    }

    const stripe = this.getStripe();
    let event: Stripe.Event;
    try {
      event = stripe.webhooks.constructEvent(rawBody, signature, this.getWebhookSecret());
    } catch {
      throw new HeadlessApiError(400, 'INVALID_STRIPE_SIGNATURE', 'Invalid Stripe webhook signature');
    }

    // Idempotency check
    const insertEvent = await this.db.query<{ event_id: string }>(
      `INSERT INTO stripe_webhook_events (event_id, event_type)
       VALUES ($1, $2)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [event.id, event.type]
    );

    if (insertEvent.rows.length === 0) {
      return { received: true, duplicate: true, eventType: event.type };
    }

    try {
      switch (event.type) {
        case 'checkout.session.completed': {
          const session = event.data.object as Stripe.Checkout.Session;
          const userId = await this.resolveUserIdFromStripe(
            session.metadata?.stararc_user_id,
            typeof session.customer === 'string' ? session.customer : session.customer?.id
          );
          if (userId) {
            await this.syncFromCheckoutSession(userId, session);
          }
          break;
        }

        case 'customer.subscription.created':
        case 'customer.subscription.updated':
        case 'customer.subscription.deleted': {
          const subscription = event.data.object as Stripe.Subscription;
          const userId = await this.resolveUserIdFromStripe(
            subscription.metadata?.stararc_user_id,
            typeof subscription.customer === 'string' ? subscription.customer : subscription.customer?.id
          );
          if (userId) {
            await this.syncFromStripeSubscription(
              userId,
              subscription,
              event.type === 'customer.subscription.deleted'
            );
          }
          break;
        }

        case 'invoice.payment_failed': {
          const invoice = event.data.object as Stripe.Invoice;
          const customerId =
            typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;
          const userId = await this.resolveUserIdFromStripe(undefined, customerId);
          if (userId) {
            await this.db.query(
              `UPDATE billing_subscriptions
               SET status = 'past_due', updated_at = NOW()
               WHERE user_id = $1`,
              [userId]
            );
          }
          break;
        }

        default:
          break;
      }
    } catch (error) {
      // Roll back idempotency marker so Stripe can retry failed processing
      await this.db.query(`DELETE FROM stripe_webhook_events WHERE event_id = $1`, [event.id]);
      throw error;
    }

    return { received: true, eventType: event.type };
  }

  private async resolveUserIdFromStripe(
    metadataUserId: string | undefined,
    customerId: string | undefined
  ): Promise<string | null> {
    if (metadataUserId) {
      return metadataUserId;
    }
    if (!customerId) {
      return null;
    }
    const result = await this.db.query<{ id: string }>(
      `SELECT id FROM auth_users WHERE stripe_customer_id = $1`,
      [customerId]
    );
    return result.rows[0]?.id ?? null;
  }

  private async syncFromCheckoutSession(
    userId: string,
    session: Stripe.Checkout.Session
  ): Promise<void> {
    const customerId =
      typeof session.customer === 'string' ? session.customer : session.customer?.id;
    if (customerId) {
      await this.db.query(
        `UPDATE auth_users
         SET stripe_customer_id = COALESCE(stripe_customer_id, $1), updated_at = NOW()
         WHERE id = $2`,
        [customerId, userId]
      );
    }

    let subscription: Stripe.Subscription | null = null;
    if (session.subscription && typeof session.subscription !== 'string') {
      subscription = session.subscription;
    } else if (typeof session.subscription === 'string') {
      subscription = await this.getStripe().subscriptions.retrieve(session.subscription);
    }

    if (subscription) {
      await this.syncFromStripeSubscription(
        userId,
        subscription,
        false,
        normalizePlanMetadata(session.metadata?.plan)
      );
      return;
    }

    const plan = normalizePlanMetadata(session.metadata?.plan) ?? 'free';
    await this.upsertSubscription(userId, {
      stripeSubscriptionId: null,
      plan,
      status: plan === 'free' ? 'inactive' : 'active',
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
    });
  }

  private async syncFromStripeSubscription(
    userId: string,
    subscription: Stripe.Subscription,
    isDeletedEvent: boolean,
    fallbackPlan?: PlanTier | null
  ): Promise<void> {
    const firstPriceId = subscription.items?.data?.[0]?.price?.id;
    const mappedPlan =
      mapStripePriceIdToPlan(firstPriceId) ??
      normalizePlanMetadata(subscription.metadata?.plan) ??
      fallbackPlan ??
      'free';

    const status: SubscriptionStatus = isDeletedEvent
      ? 'canceled'
      : mapStripeSubscriptionStatus(subscription.status);

    const effectiveStoredPlan: PlanTier = status === 'canceled' ? 'free' : mappedPlan;
    const currentPeriodEnd = subscription.current_period_end
      ? new Date(subscription.current_period_end * 1000)
      : null;

    await this.upsertSubscription(userId, {
      stripeSubscriptionId: subscription.id,
      plan: effectiveStoredPlan,
      status,
      currentPeriodEnd,
      cancelAtPeriodEnd: Boolean(subscription.cancel_at_period_end),
    });
  }

  private async upsertSubscription(
    userId: string,
    data: {
      stripeSubscriptionId: string | null;
      plan: PlanTier;
      status: SubscriptionStatus;
      currentPeriodEnd: Date | null;
      cancelAtPeriodEnd: boolean;
    }
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO billing_subscriptions (
         user_id,
         stripe_subscription_id,
         plan,
         status,
         current_period_end,
         cancel_at_period_end,
         updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, billing_subscriptions.stripe_subscription_id),
         plan = EXCLUDED.plan,
         status = EXCLUDED.status,
         current_period_end = EXCLUDED.current_period_end,
         cancel_at_period_end = EXCLUDED.cancel_at_period_end,
         updated_at = NOW()`,
      [
        userId,
        data.stripeSubscriptionId,
        data.plan,
        data.status,
        data.currentPeriodEnd,
        data.cancelAtPeriodEnd,
      ]
    );
  }
}

let defaultBillingService: HeadlessBillingService | null = null;

export function getHeadlessBillingService(): HeadlessBillingService {
  if (!defaultBillingService) {
    defaultBillingService = new HeadlessBillingService();
  }
  return defaultBillingService;
}
