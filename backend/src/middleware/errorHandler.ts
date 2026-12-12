import { Request, Response, NextFunction } from 'express';

export interface AppError extends Error {
  status?: number;
  statusCode?: number;
  code?: string;
  type?: string;
  isOperational?: boolean;
}

export const errorHandler = (
  err: AppError,
  _req: Request,
  res: Response,
  _next: NextFunction
): void => {
  if (res.headersSent) {
    return;
  }

  if (process.env.NODE_ENV === 'development') {
    console.error('Error:', err);
  } else if (process.env.NODE_ENV !== 'test') {
    console.error('Error ID:', Date.now(), err.name, err.message);
  }

  // Malformed JSON payload from express.json()
  if (
    err instanceof SyntaxError ||
    err.type === 'entity.parse.failed'
  ) {
    res.status(400).json({
      error: 'Invalid JSON payload',
      code: 'INVALID_JSON',
    });
    return;
  }

  // Body size limit exceeded
  if (err.type === 'entity.too.large') {
    res.status(413).json({
      error: 'Request payload too large',
      code: 'PAYLOAD_TOO_LARGE',
    });
    return;
  }

  // Multer upload errors
  if (err.name === 'MulterError') {
    if (err.code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({
        error: 'Uploaded file exceeds the 10 MB size limit',
        code: 'FILE_TOO_LARGE',
      });
      return;
    }
    res.status(400).json({
      error: err.message || 'Invalid file upload',
      code: 'INVALID_UPLOAD',
    });
    return;
  }

  // JWT verification errors
  if (
    err.name === 'JsonWebTokenError' ||
    err.name === 'TokenExpiredError' ||
    err.name === 'NotBeforeError'
  ) {
    res.status(401).json({
      error: 'Invalid or expired token',
      code: 'INVALID_TOKEN',
    });
    return;
  }

  // PostgreSQL constraint / driver errors
  const pgCode = typeof err.code === 'string' ? err.code : '';
  if (pgCode === '23505') {
    res.status(400).json({
      error: 'Duplicate entry',
      code: 'DUPLICATE_ENTRY',
    });
    return;
  }
  if (pgCode === '23503') {
    res.status(400).json({
      error: 'Referenced resource not found',
      code: 'REFERENCE_NOT_FOUND',
    });
    return;
  }
  if (pgCode === '23502') {
    res.status(400).json({
      error: 'Required field missing',
      code: 'MISSING_FIELD',
    });
    return;
  }

  const rawStatus = err.statusCode ?? err.status ?? 500;
  const statusCode =
    typeof rawStatus === 'number' && rawStatus >= 400 && rawStatus < 600
      ? rawStatus
      : 500;

  if (statusCode >= 500) {
    const isProd = process.env.NODE_ENV === 'production';
    res.status(statusCode).json({
      error: isProd ? 'Internal server error' : err.message || 'Internal server error',
      code: typeof err.code === 'string' && err.code ? err.code : 'INTERNAL_ERROR',
    });
    return;
  }

  res.status(statusCode).json({
    error: err.message || 'Bad request',
    code: typeof err.code === 'string' && err.code ? err.code : 'BAD_REQUEST',
  });
};
