import { Request, Response, NextFunction } from 'express';
import { getPlanJwtService, PlanJwtPayload, PlanJwtService } from '../services/planJwtService';

export interface PlanAuthenticatedRequest extends Request {
  planAuth?: PlanJwtPayload;
}

export function createRequirePlanToken(jwtService?: PlanJwtService) {
  return (req: PlanAuthenticatedRequest, res: Response, next: NextFunction): void => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({
        error: 'Authorization header with Bearer plan token is required',
        code: 'MISSING_TOKEN',
      });
      return;
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      res.status(401).json({
        error: 'Bearer token is empty',
        code: 'MISSING_TOKEN',
      });
      return;
    }

    try {
      const service = jwtService ?? getPlanJwtService();
      req.planAuth = service.verifyPlanToken(token);
      next();
    } catch {
      res.status(401).json({
        error: 'Invalid or expired plan token',
        code: 'INVALID_TOKEN',
      });
    }
  };
}

/**
 * Optional Plan-JWT authentication middleware.
 * - No Authorization header: allowed as anonymous (req.planAuth remains undefined).
 * - Authorization header present: MUST be a valid Bearer Plan-JWT; malformed, invalid,
 *   or expired tokens fail closed with HTTP 401 (never fall back to anonymous).
 */
export function createOptionalPlanToken(jwtService?: PlanJwtService) {
  return (req: PlanAuthenticatedRequest, res: Response, next: NextFunction): void => {
    const authHeader = req.headers.authorization;
    if (authHeader === undefined) {
      next();
      return;
    }

    if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      res.status(401).json({
        error: 'Invalid or expired plan token',
        code: 'INVALID_TOKEN',
      });
      return;
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      res.status(401).json({
        error: 'Invalid or expired plan token',
        code: 'INVALID_TOKEN',
      });
      return;
    }

    try {
      const service = jwtService ?? getPlanJwtService();
      req.planAuth = service.verifyPlanToken(token);
      next();
    } catch {
      res.status(401).json({
        error: 'Invalid or expired plan token',
        code: 'INVALID_TOKEN',
      });
    }
  };
}

export const requirePlanToken = createRequirePlanToken();
export const optionalPlanAuth = createOptionalPlanToken();
