import express, { Response } from 'express';
import rateLimit from 'express-rate-limit';
import {
  createRequirePlanToken,
  PlanAuthenticatedRequest,
} from '../middleware/planAuth';
import { HeadlessApiError } from '../services/headlessAuthService';
import { PlanJwtService } from '../services/planJwtService';
import {
  getVaultService,
  VaultConflictError,
  VaultService,
} from '../services/vaultService';

function handleVaultRouteError(res: Response, error: unknown): void {
  if (error instanceof VaultConflictError) {
    const current = error.currentVault
      ? {
          header: error.currentVault.header,
          ciphertext: error.currentVault.ciphertext,
          etag: error.currentVault.etag,
          snapshotVersion: error.currentVault.snapshotVersion,
          sizeBytes: error.currentVault.sizeBytes,
          updatedAt: error.currentVault.updatedAt,
        }
      : null;

    if (current?.etag) {
      res.setHeader('ETag', `"${current.etag}"`);
    }
    res.status(409).json({
      error: error.message,
      code: error.code,
      vault: current,
    });
    return;
  }

  if (error instanceof HeadlessApiError) {
    res.status(error.statusCode).json({
      error: error.message,
      code: error.code,
    });
    return;
  }

  // Never log request body or ciphertext — log only non-sensitive error metadata
  const errName = error instanceof Error ? error.name : 'UnknownError';
  const errMsg = error instanceof Error ? error.message : 'Internal server error';
  console.error(`❌ Vault route error (${errName}): ${errMsg}`);
  res.status(500).json({
    error: 'Internal server error',
    code: 'INTERNAL_ERROR',
  });
}

export interface CreateVaultRouterOptions {
  vaultService?: VaultService;
  planJwtService?: PlanJwtService;
  /** Override PUT rate-limit (requests per minute); defaults to 30/min (disabled in NODE_ENV=test unless explicitly passed) */
  putRateLimitPerMinute?: number;
}

export function createVaultRouter(options: CreateVaultRouterOptions = {}): express.Router {
  const router = express.Router();
  const requirePlanToken = createRequirePlanToken(options.planJwtService);
  const getService = () => options.vaultService ?? getVaultService();

  // Never cache encrypted vault responses in intermediate proxies or browser HTTP cache
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // Dedicated 10 MB JSON parser for vault payloads (Zero-Knowledge blobs)
  router.use(
    express.json({
      limit: '10mb',
      strict: true,
    })
  );

  // Convert body-parser payload too large into clean JSON 413 response
  router.use(
    (
      err: any,
      _req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (err && (err.type === 'entity.too.large' || err.status === 413)) {
        res.status(413).json({
          error: 'Encrypted vault exceeds the 10 MB size limit.',
          code: 'VAULT_TOO_LARGE',
        });
        return;
      }
      if (err && err.type === 'entity.parse.failed') {
        res.status(400).json({
          error: 'Invalid JSON payload.',
          code: 'INVALID_JSON',
        });
        return;
      }
      next(err);
    }
  );

  // Dedicated rate limiter for PUT /api/vault (30/min per user/IP)
  const shouldApplyPutRateLimit =
    typeof options.putRateLimitPerMinute === 'number' || process.env.NODE_ENV !== 'test';
  const putLimiter = shouldApplyPutRateLimit
    ? rateLimit({
        windowMs: 60 * 1000,
        max: options.putRateLimitPerMinute ?? 30,
        standardHeaders: true,
        legacyHeaders: false,
        keyGenerator: (req: PlanAuthenticatedRequest) =>
          req.planAuth?.sub || req.ip || 'unknown',
        message: {
          error: 'Too many vault sync uploads. Please wait a moment and try again.',
          code: 'VAULT_RATE_LIMITED',
        },
      })
    : (_req: express.Request, _res: express.Response, next: express.NextFunction) => next();

  // GET /api/vault/meta — lightweight metadata check for focus/startup pull
  router.get(
    '/meta',
    requirePlanToken,
    async (req: PlanAuthenticatedRequest, res: Response): Promise<void> => {
      try {
        if (!req.planAuth) {
          res.status(401).json({ error: 'Unauthorized', code: 'INVALID_TOKEN' });
          return;
        }
        const meta = await getService().getMeta(req.planAuth);
        if (meta.etag) {
          res.setHeader('ETag', `"${meta.etag}"`);
        }
        res.status(200).json(meta);
      } catch (error) {
        handleVaultRouteError(res, error);
      }
    }
  );

  // GET /api/vault — fetch encrypted vault blob or { vault: null }
  router.get(
    '/',
    requirePlanToken,
    async (req: PlanAuthenticatedRequest, res: Response): Promise<void> => {
      try {
        if (!req.planAuth) {
          res.status(401).json({ error: 'Unauthorized', code: 'INVALID_TOKEN' });
          return;
        }
        const result = await getService().getVault(req.planAuth);
        if (!result.vault) {
          res.status(200).json({ vault: null, accessMode: result.accessMode });
          return;
        }
        res.setHeader('ETag', `"${result.vault.etag}"`);
        res.status(200).json({
          ...result.vault,
          accessMode: result.accessMode,
        });
      } catch (error) {
        handleVaultRouteError(res, error);
      }
    }
  );

  // PUT /api/vault — atomic optimistic-locking upload with If-Match / If-None-Match
  router.put(
    '/',
    requirePlanToken,
    putLimiter,
    async (req: PlanAuthenticatedRequest, res: Response): Promise<void> => {
      try {
        if (!req.planAuth) {
          res.status(401).json({ error: 'Unauthorized', code: 'INVALID_TOKEN' });
          return;
        }

        const { header, ciphertext, snapshotVersion } = req.body ?? {};
        const ifMatch = req.header('if-match');
        const ifNoneMatch = req.header('if-none-match');

        const preconditions: { ifMatch?: string; ifNoneMatch?: string } = {};
        if (typeof ifMatch === 'string') preconditions.ifMatch = ifMatch;
        if (typeof ifNoneMatch === 'string') preconditions.ifNoneMatch = ifNoneMatch;

        const result = await getService().putVault(
          req.planAuth,
          { header, ciphertext, snapshotVersion },
          preconditions
        );

        res.setHeader('ETag', `"${result.vault.etag}"`);
        res.status(200).json({
          etag: result.vault.etag,
          snapshotVersion: result.vault.snapshotVersion,
          sizeBytes: result.vault.sizeBytes,
          updatedAt: result.vault.updatedAt,
          created: result.created,
        });
      } catch (error) {
        handleVaultRouteError(res, error);
      }
    }
  );

  // DELETE /api/vault — delete current vault + all history versions
  router.delete(
    '/',
    requirePlanToken,
    async (req: PlanAuthenticatedRequest, res: Response): Promise<void> => {
      try {
        if (!req.planAuth) {
          res.status(401).json({ error: 'Unauthorized', code: 'INVALID_TOKEN' });
          return;
        }
        const result = await getService().deleteVault(req.planAuth);
        res.status(200).json(result);
      } catch (error) {
        handleVaultRouteError(res, error);
      }
    }
  );

  // GET /api/vault/history — list up to 5 previous encrypted versions
  router.get(
    '/history',
    requirePlanToken,
    async (req: PlanAuthenticatedRequest, res: Response): Promise<void> => {
      try {
        if (!req.planAuth) {
          res.status(401).json({ error: 'Unauthorized', code: 'INVALID_TOKEN' });
          return;
        }
        const versions = await getService().listHistory(req.planAuth);
        res.status(200).json({ versions });
      } catch (error) {
        handleVaultRouteError(res, error);
      }
    }
  );

  // POST /api/vault/history/:id/restore — restore a previous encrypted version
  router.post(
    '/history/:id/restore',
    requirePlanToken,
    async (req: PlanAuthenticatedRequest, res: Response): Promise<void> => {
      try {
        if (!req.planAuth) {
          res.status(401).json({ error: 'Unauthorized', code: 'INVALID_TOKEN' });
          return;
        }
        const historyId = req.params.id ?? '';
        const restored = await getService().restoreHistoryVersion(req.planAuth, historyId);
        res.setHeader('ETag', `"${restored.etag}"`);
        res.status(200).json({
          ...restored,
        });
      } catch (error) {
        handleVaultRouteError(res, error);
      }
    }
  );

  return router;
}

export default createVaultRouter();
