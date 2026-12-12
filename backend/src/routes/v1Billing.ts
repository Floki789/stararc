import express, { Response } from 'express';
import {
  createRequirePlanToken,
  PlanAuthenticatedRequest,
} from '../middleware/planAuth';
import { HeadlessApiError } from '../services/headlessAuthService';
import {
  getHeadlessBillingService,
  HeadlessBillingService,
} from '../services/headlessBillingService';
import { PlanJwtService } from '../services/planJwtService';

function handleRouteError(res: Response, error: unknown): void {
  if (error instanceof HeadlessApiError) {
    res.status(error.statusCode).json({
      error: error.message,
      code: error.code,
    });
    return;
  }

  console.error('❌ Headless billing route error:', error);
  res.status(500).json({
    error: 'Internal server error',
    code: 'INTERNAL_ERROR',
  });
}

export function createV1BillingRouter(options?: {
  billingService?: HeadlessBillingService;
  planJwtService?: PlanJwtService;
}): express.Router {
  const router = express.Router();
  const requirePlanToken = createRequirePlanToken(options?.planJwtService);
  const getService = () => options?.billingService ?? getHeadlessBillingService();

  // POST /v1/billing/checkout
  router.post(
    '/checkout',
    requirePlanToken,
    async (req: PlanAuthenticatedRequest, res: Response): Promise<void> => {
      try {
        const userId = req.planAuth?.sub;
        if (!userId) {
          res.status(401).json({ error: 'Unauthorized', code: 'INVALID_TOKEN' });
          return;
        }

        const { plan, successUrl, cancelUrl, locale } = req.body ?? {};
        if (typeof plan !== 'string' || typeof successUrl !== 'string' || typeof cancelUrl !== 'string') {
          res.status(400).json({
            error: 'plan, successUrl, and cancelUrl are required',
            code: 'MISSING_FIELDS',
          });
          return;
        }

        const result = await getService().createCheckoutSession(
          userId,
          plan,
          successUrl,
          cancelUrl,
          typeof locale === 'string' ? locale : 'de'
        );

        res.status(200).json(result);
      } catch (error) {
        handleRouteError(res, error);
      }
    }
  );

  // POST /v1/billing/checkout/confirm
  router.post(
    '/checkout/confirm',
    requirePlanToken,
    async (req: PlanAuthenticatedRequest, res: Response): Promise<void> => {
      try {
        const userId = req.planAuth?.sub;
        if (!userId) {
          res.status(401).json({ error: 'Unauthorized', code: 'INVALID_TOKEN' });
          return;
        }

        const { sessionId } = req.body ?? {};
        if (typeof sessionId !== 'string' || !sessionId.trim()) {
          res.status(400).json({
            error: 'sessionId is required',
            code: 'INVALID_SESSION_ID',
          });
          return;
        }

        const bundle = await getService().confirmCheckoutSession(userId, sessionId);
        res.status(200).json(bundle);
      } catch (error) {
        handleRouteError(res, error);
      }
    }
  );

  // POST /v1/billing/portal
  router.post(
    '/portal',
    requirePlanToken,
    async (req: PlanAuthenticatedRequest, res: Response): Promise<void> => {
      try {
        const userId = req.planAuth?.sub;
        if (!userId) {
          res.status(401).json({ error: 'Unauthorized', code: 'INVALID_TOKEN' });
          return;
        }

        const { returnUrl } = req.body ?? {};
        if (typeof returnUrl !== 'string' || !returnUrl.trim()) {
          res.status(400).json({
            error: 'returnUrl is required',
            code: 'INVALID_REDIRECT_URL',
          });
          return;
        }

        const result = await getService().createBillingPortalSession(userId, returnUrl);
        res.status(200).json(result);
      } catch (error) {
        handleRouteError(res, error);
      }
    }
  );

  return router;
}

export default createV1BillingRouter();
