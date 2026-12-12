import express, { Request, Response } from 'express';
import {
  createRequirePlanToken,
  PlanAuthenticatedRequest,
} from '../middleware/planAuth';
import {
  getHeadlessAuthService,
  HeadlessApiError,
  HeadlessAuthService,
} from '../services/headlessAuthService';
import { PlanJwtService } from '../services/planJwtService';

function handleRouteError(res: Response, error: unknown): void {
  if (error instanceof HeadlessApiError) {
    res.status(error.statusCode).json({
      error: error.message,
      code: error.code,
    });
    return;
  }

  console.error('❌ Headless auth route error:', error);
  res.status(500).json({
    error: 'Internal server error',
    code: 'INTERNAL_ERROR',
  });
}

export interface CreateV1AuthRouterOptions {
  authService?: HeadlessAuthService;
  planJwtService?: PlanJwtService;
}

export function createV1AuthRouter(
  options?: HeadlessAuthService | CreateV1AuthRouterOptions
): express.Router {
  const router = express.Router();
  const resolvedOptions: CreateV1AuthRouterOptions =
    options instanceof HeadlessAuthService ? { authService: options } : options ?? {};
  const getService = () => resolvedOptions.authService ?? getHeadlessAuthService();
  const requirePlanToken = createRequirePlanToken(resolvedOptions.planJwtService);

  // POST /v1/auth/otp/request
  router.post('/otp/request', async (req: Request, res: Response): Promise<void> => {
    try {
      const { email, locale } = req.body ?? {};
      if (typeof email !== 'string') {
        res.status(400).json({ error: 'Email is required', code: 'INVALID_EMAIL' });
        return;
      }

      const mode = req.body?.mode === 'upgrade' ? 'upgrade' : 'login';
      const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
      const result = await getService().requestOtp(
        email,
        typeof locale === 'string' ? locale : 'de',
        clientIp,
        mode
      );

      res.status(200).json(result);
    } catch (error) {
      handleRouteError(res, error);
    }
  });

  // POST /v1/auth/otp/verify
  router.post('/otp/verify', async (req: Request, res: Response): Promise<void> => {
    try {
      const { email, code } = req.body ?? {};
      if (typeof email !== 'string' || typeof code !== 'string') {
        res.status(400).json({
          error: 'Email and 6-digit code are required',
          code: 'MISSING_FIELDS',
        });
        return;
      }

      const mode = req.body?.mode === 'upgrade' ? 'upgrade' : 'login';
      const bundle = await getService().verifyOtp(email, code, mode);
      res.status(200).json(bundle);
    } catch (error) {
      handleRouteError(res, error);
    }
  });

  // POST /v1/auth/refresh
  router.post('/refresh', async (req: Request, res: Response): Promise<void> => {
    try {
      const { refreshToken } = req.body ?? {};
      if (typeof refreshToken !== 'string' || !refreshToken.trim()) {
        res.status(401).json({
          error: 'Refresh token is required',
          code: 'INVALID_REFRESH_TOKEN',
        });
        return;
      }

      const bundle = await getService().refreshSession(refreshToken);
      res.status(200).json(bundle);
    } catch (error) {
      handleRouteError(res, error);
    }
  });

  // POST /v1/auth/logout
  router.post('/logout', async (req: Request, res: Response): Promise<void> => {
    try {
      const { refreshToken } = req.body ?? {};
      if (typeof refreshToken === 'string' && refreshToken.trim()) {
        await getService().logout(refreshToken);
      }

      res.status(200).json({ ok: true });
    } catch (error) {
      handleRouteError(res, error);
    }
  });

  // DELETE /v1/auth/account (deletes user account and cascades vault_blobs + vault_blob_history)
  router.delete(
    '/account',
    requirePlanToken,
    async (req: PlanAuthenticatedRequest, res: Response): Promise<void> => {
      try {
        const userId = req.planAuth?.sub;
        if (!userId) {
          res.status(401).json({ error: 'Authentication required', code: 'INVALID_TOKEN' });
          return;
        }

        const result = await getService().deleteAccount(userId);
        res.status(200).json({ ok: true, deleted: result.deleted });
      } catch (error) {
        handleRouteError(res, error);
      }
    }
  );

  return router;
}

export default createV1AuthRouter();
