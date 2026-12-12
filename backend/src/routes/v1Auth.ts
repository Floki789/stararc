import express, { Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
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

export const REFRESH_COOKIE_NAME = 'stararc_refresh';
export const REFRESH_COOKIE_MAX_AGE_SECONDS = 90 * 24 * 60 * 60; // 7776000 (90 days)
const DEFAULT_OTP_VERIFY_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_OTP_VERIFY_RATE_LIMIT_MAX = 10;

function readCookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) {
    return undefined;
  }

  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex === -1) {
      continue;
    }
    const key = part.slice(0, eqIndex).trim();
    if (key === name) {
      const rawValue = part.slice(eqIndex + 1).trim();
      if (!rawValue) {
        return undefined;
      }
      try {
        return decodeURIComponent(rawValue);
      } catch {
        return rawValue;
      }
    }
  }

  return undefined;
}

function readRefreshTokenFromRequest(req: Request): string {
  const fromCookie = readCookieValue(req.headers.cookie, REFRESH_COOKIE_NAME);
  if (typeof fromCookie === 'string' && fromCookie.trim()) {
    return fromCookie.trim();
  }
  const fromBody = req.body?.refreshToken;
  if (typeof fromBody === 'string' && fromBody.trim()) {
    return fromBody.trim();
  }
  return '';
}

function setRefreshCookie(res: Response, refreshToken: string): void {
  res.cookie(REFRESH_COOKIE_NAME, refreshToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    path: '/v1/auth',
    maxAge: REFRESH_COOKIE_MAX_AGE_SECONDS * 1000,
  });
}

function clearRefreshCookie(res: Response): void {
  res.clearCookie(REFRESH_COOKIE_NAME, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    path: '/v1/auth',
  });
}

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
  /** Override OTP verify rate limit window in ms (defaults to 15 min) */
  otpVerifyRateLimitWindowMs?: number;
  /** Override OTP verify rate limit max requests per window per IP (defaults to 10; disabled in NODE_ENV=test unless explicitly passed) */
  otpVerifyRateLimitMax?: number;
}

export function createV1AuthRouter(
  options?: HeadlessAuthService | CreateV1AuthRouterOptions
): express.Router {
  const router = express.Router();
  const resolvedOptions: CreateV1AuthRouterOptions =
    options instanceof HeadlessAuthService ? { authService: options } : options ?? {};
  const getService = () => resolvedOptions.authService ?? getHeadlessAuthService();
  const requirePlanToken = createRequirePlanToken(resolvedOptions.planJwtService);

  const shouldApplyVerifyRateLimit =
    typeof resolvedOptions.otpVerifyRateLimitMax === 'number' ||
    process.env.NODE_ENV !== 'test';

  const otpVerifyLimiter = shouldApplyVerifyRateLimit
    ? rateLimit({
        windowMs:
          resolvedOptions.otpVerifyRateLimitWindowMs ?? DEFAULT_OTP_VERIFY_RATE_LIMIT_WINDOW_MS,
        max: resolvedOptions.otpVerifyRateLimitMax ?? DEFAULT_OTP_VERIFY_RATE_LIMIT_MAX,
        standardHeaders: true,
        legacyHeaders: false,
        message: {
          error: 'Too many verification attempts. Please try again later.',
          code: 'OTP_VERIFY_RATE_LIMITED',
        },
      })
    : (_req: Request, _res: Response, next: express.NextFunction) => next();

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
  router.post(
    '/otp/verify',
    otpVerifyLimiter,
    async (req: Request, res: Response): Promise<void> => {
      try {
        const { email, code, locale } = req.body ?? {};
        if (typeof email !== 'string' || typeof code !== 'string') {
          res.status(400).json({
            error: 'Email and 6-digit code are required',
            code: 'MISSING_FIELDS',
          });
          return;
        }

        const mode = req.body?.mode === 'upgrade' ? 'upgrade' : 'login';
        const bundle = await getService().verifyOtp(
          email,
          code,
          mode,
          typeof locale === 'string' ? locale : undefined
        );
        setRefreshCookie(res, bundle.refreshToken);
        res.status(200).json({
          ...bundle,
          hasRefreshCookie: true,
        });
      } catch (error) {
        handleRouteError(res, error);
      }
    }
  );

  // POST /v1/auth/refresh
  router.post('/refresh', async (req: Request, res: Response): Promise<void> => {
    try {
      const refreshToken = readRefreshTokenFromRequest(req);
      if (!refreshToken) {
        res.status(401).json({
          error: 'Refresh token is required',
          code: 'INVALID_REFRESH_TOKEN',
        });
        return;
      }

      const bundle = await getService().refreshSession(refreshToken);
      setRefreshCookie(res, bundle.refreshToken);
      res.status(200).json({
        ...bundle,
        hasRefreshCookie: true,
      });
    } catch (error) {
      handleRouteError(res, error);
    }
  });

  // POST /v1/auth/logout
  router.post('/logout', async (req: Request, res: Response): Promise<void> => {
    try {
      const refreshToken = readRefreshTokenFromRequest(req);
      if (refreshToken) {
        await getService().logout(refreshToken);
      }

      clearRefreshCookie(res);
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
        clearRefreshCookie(res);
        res.status(200).json({ ok: true, deleted: result.deleted });
      } catch (error) {
        handleRouteError(res, error);
      }
    }
  );

  return router;
}

export default createV1AuthRouter();
