import express, { NextFunction, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import {
  createOptionalPlanToken,
  PlanAuthenticatedRequest,
} from '../middleware/planAuth';
import {
  ALLOWED_DOCUMENT_TYPES,
  DocumentAnalysisError,
  DocumentAnalysisService,
  DocumentPosition,
  DocumentType,
  getDocumentAnalysisService,
} from '../services/documentAnalysisService';
import { PlanJwtService } from '../services/planJwtService';

export interface CreateDocumentRouterOptions {
  documentAnalysisService?: DocumentAnalysisService;
  planJwtService?: PlanJwtService;
  documentRateLimitWindowMs?: number;
  documentRateLimitPerWindow?: number;
  documentRateLimitPerWindowAnonymous?: number;
  documentRateLimitPerWindowAuthenticated?: number;
}

export function createDocumentRouter(
  options: CreateDocumentRouterOptions = {}
): express.Router {
  const router = express.Router();
  const optionalPlanAuth = createOptionalPlanToken(options.planJwtService);
  const getAnalysisService = () =>
    options.documentAnalysisService ?? getDocumentAnalysisService();

  const shouldApplyRateLimit =
    typeof options.documentRateLimitPerWindow === 'number' ||
    typeof options.documentRateLimitPerWindowAnonymous === 'number' ||
    typeof options.documentRateLimitPerWindowAuthenticated === 'number' ||
    process.env.NODE_ENV !== 'test';

  const windowMs = options.documentRateLimitWindowMs ?? 15 * 60 * 1000;
  const anonMax =
    options.documentRateLimitPerWindowAnonymous ??
    options.documentRateLimitPerWindow ??
    10;
  const authMax =
    options.documentRateLimitPerWindowAuthenticated ??
    options.documentRateLimitPerWindow ??
    30;

  const documentRateLimiter = shouldApplyRateLimit
    ? rateLimit({
        windowMs,
        max: (req: PlanAuthenticatedRequest) => (req.planAuth ? authMax : anonMax),
        standardHeaders: true,
        legacyHeaders: false,
        keyGenerator: (req: PlanAuthenticatedRequest) =>
          req.planAuth ? `sub:${req.planAuth.sub}` : `ip:${req.ip || 'unknown'}`,
        message: {
          error: 'Too many document requests. Please try again later.',
          code: 'RATE_LIMIT_EXCEEDED',
        },
      })
    : (_req: Request, _res: Response, next: NextFunction) => next();

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: 10 * 1024 * 1024, // 10 MB
      files: 1,
    },
  });

  // Never cache document analysis responses
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // POST /api/document/analyze
  router.post(
    '/analyze',
    optionalPlanAuth,
    documentRateLimiter,
    upload.single('croppedImage'),
    async (
      req: PlanAuthenticatedRequest,
      res: Response,
      next: NextFunction
    ): Promise<void> => {
      try {
        const privacyCheckPassed = req.body?.privacyCheckPassed;
        if (privacyCheckPassed !== 'true') {
          res.status(400).json({
            error: 'Explicit AI privacy consent is required',
            code: 'PRIVACY_CONSENT_REQUIRED',
          });
          return;
        }

        const rawDocType = req.body?.documentType;
        let documentType: DocumentType = 'securities_depot';
        if (rawDocType !== undefined && String(rawDocType).trim() !== '') {
          const trimmed = String(rawDocType).trim() as DocumentType;
          if (!ALLOWED_DOCUMENT_TYPES.has(trimmed)) {
            res.status(400).json({
              error: 'Unsupported documentType',
              code: 'INVALID_DOCUMENT_TYPE',
            });
            return;
          }
          documentType = trimmed;
        }

        if (!req.file || !Buffer.isBuffer(req.file.buffer) || req.file.buffer.length === 0) {
          res.status(400).json({
            error: 'No croppedImage file uploaded',
            code: 'MISSING_FILE',
          });
          return;
        }

        const analysis = await getAnalysisService().analyzeDocumentBuffer(
          req.file.buffer,
          documentType
        );

        res.status(200).json({
          success: true,
          status: 'completed',
          analysis,
        });
      } catch (error: unknown) {
        if (error instanceof DocumentAnalysisError) {
          res.status(error.statusCode).json({
            error: error.message,
            code: error.code,
          });
          return;
        }
        next(error);
      }
    }
  );

  // POST /api/document/enrich
  router.post(
    '/enrich',
    optionalPlanAuth,
    documentRateLimiter,
    async (
      req: PlanAuthenticatedRequest,
      res: Response,
      next: NextFunction
    ): Promise<void> => {
      try {
        const { positions } = (req.body ?? {}) as { positions?: unknown };

        if (!Array.isArray(positions)) {
          res.status(400).json({
            error: 'positions array is required',
            code: 'INVALID_POSITIONS',
          });
          return;
        }

        const cappedPositions = positions.slice(0, 50) as DocumentPosition[];
        const enrichedPositions =
          await getAnalysisService().enrichPositionsWithEODHD(cappedPositions);

        res.status(200).json({
          success: true,
          positions: enrichedPositions,
        });
      } catch (error: unknown) {
        next(error);
      }
    }
  );

  return router;
}

export default createDocumentRouter();
