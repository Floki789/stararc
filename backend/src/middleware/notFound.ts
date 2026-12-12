import { Request, Response, NextFunction } from 'express';

export const notFound = (req: Request, res: Response, _next: NextFunction): void => {
  res.status(404).json({
    error: `Not found - ${req.originalUrl || req.url}`,
    code: 'NOT_FOUND',
  });
};
