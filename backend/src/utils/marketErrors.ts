import { Response } from 'express';

export class MarketDataUnavailableError extends Error {
  public readonly statusCode: 502 | 503;
  public readonly code = 'MARKET_DATA_UNAVAILABLE' as const;
  public readonly fallbackAllowed = false as const;
  public readonly details?: unknown;

  constructor(
    message = 'Market data unavailable',
    statusCode: 502 | 503 = 503,
    details?: unknown
  ) {
    super(message);
    this.name = 'MarketDataUnavailableError';
    this.statusCode = statusCode;
    if (details !== null && details !== undefined) {
      this.details = details;
    }
    Object.setPrototypeOf(this, MarketDataUnavailableError.prototype);
  }
}

export class SymbolNotFoundError extends Error {
  public readonly statusCode = 404 as const;
  public readonly code = 'SYMBOL_NOT_FOUND' as const;
  public readonly fallbackAllowed = false as const;
  public readonly symbol?: string;

  constructor(message = 'Symbol not found', symbol?: string | null) {
    super(message);
    this.name = 'SymbolNotFoundError';
    if (symbol) {
      this.symbol = symbol;
    }
    Object.setPrototypeOf(this, SymbolNotFoundError.prototype);
  }
}

export function isMarketDataUnavailableError(
  error: unknown
): error is MarketDataUnavailableError {
  return Boolean(
    error &&
      (error instanceof MarketDataUnavailableError ||
        (error as { code?: unknown }).code === 'MARKET_DATA_UNAVAILABLE')
  );
}

export function isSymbolNotFoundError(
  error: unknown
): error is SymbolNotFoundError {
  return Boolean(
    error &&
      (error instanceof SymbolNotFoundError ||
        (error as { code?: unknown }).code === 'SYMBOL_NOT_FOUND')
  );
}

export function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as { name?: unknown; message?: unknown; code?: unknown };
  const name = typeof err.name === 'string' ? err.name : '';
  const message = typeof err.message === 'string' ? err.message : '';
  const code = typeof err.code === 'string' ? err.code : '';
  return (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    code === 'ETIMEDOUT' ||
    code === 'ABORT_ERR' ||
    /aborted|timeout|timed out/i.test(message)
  );
}

export function sendMarketError(
  res: Response,
  error: unknown,
  fallbackMessage = 'Market data unavailable'
): Response {
  if (isSymbolNotFoundError(error)) {
    return res.status(404).json({
      error: error.message || 'Symbol not found',
      code: 'SYMBOL_NOT_FOUND',
      fallbackAllowed: false,
    });
  }

  const errObj =
    error && typeof error === 'object'
      ? (error as { statusCode?: unknown; message?: unknown })
      : null;
  const statusCode =
    errObj && (errObj.statusCode === 502 || errObj.statusCode === 503)
      ? errObj.statusCode
      : 503;

  const message =
    errObj && typeof errObj.message === 'string' && errObj.message
      ? errObj.message
      : fallbackMessage;

  return res.status(statusCode).json({
    error: message,
    code: 'MARKET_DATA_UNAVAILABLE',
    fallbackAllowed: false,
  });
}
