import express, { Request, Response } from 'express';
import { HeadlessApiError } from '../services/headlessAuthService';
import {
  getHeadlessBillingService,
  HeadlessBillingService,
} from '../services/headlessBillingService';

export function createV1WebhooksRouter(billingService?: HeadlessBillingService): express.Router {
  const router = express.Router();
  const getService = () => billingService ?? getHeadlessBillingService();

  // POST /v1/webhooks/stripe (expects express.raw({ type: 'application/json' }) before JSON parser)
  router.post('/stripe', async (req: Request, res: Response): Promise<void> => {
    try {
      const signature = req.headers['stripe-signature'];
      const sigHeader = Array.isArray(signature) ? signature[0] : signature;
      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body ?? ''), 'utf8');

      const result = await getService().handleStripeWebhook(rawBody, sigHeader);
      res.status(200).json(result);
    } catch (error) {
      if (error instanceof HeadlessApiError) {
        res.status(error.statusCode).json({
          error: error.message,
          code: error.code,
        });
        return;
      }

      console.error('❌ Stripe webhook error:', error);
      res.status(500).json({
        error: 'Webhook processing failed',
        code: 'WEBHOOK_ERROR',
      });
    }
  });

  return router;
}

export default createV1WebhooksRouter();
