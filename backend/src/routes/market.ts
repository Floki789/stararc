import express, { NextFunction, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { EODHDService, getEodhdService } from '../services/eodhdService';
import {
  ExchangeRateService,
  getExchangeRateService,
} from '../services/exchangeRateService';
import { getMetalPriceService, MetalPriceService } from '../services/metalPriceService';
import {
  BitcoinPriceService,
  getBitcoinPriceService,
} from '../services/bitcoinPriceService';
import { sendMarketError } from '../utils/marketErrors';

const METAL_ALIASES: Record<string, string> = {
  gold: 'XAU',
  xau: 'XAU',
  silver: 'XAG',
  xag: 'XAG',
  platinum: 'XPT',
  xpt: 'XPT',
  palladium: 'XPD',
  xpd: 'XPD',
};

export interface CreateMarketRouterOptions {
  eodhdService?: EODHDService;
  exchangeRateService?: ExchangeRateService;
  metalPriceService?: MetalPriceService;
  bitcoinPriceService?: BitcoinPriceService;
  marketRateLimitWindowMs?: number;
  marketRateLimitPerMinute?: number;
  batchRateLimitPerMinute?: number;
}

export function createMarketRouter(
  options: CreateMarketRouterOptions = {}
): express.Router {
  const router = express.Router();

  const getEodhd = () => options.eodhdService ?? getEodhdService();
  const getFx = () => options.exchangeRateService ?? getExchangeRateService();
  const getMetals = () => options.metalPriceService ?? getMetalPriceService();
  const getBitcoin = () => options.bitcoinPriceService ?? getBitcoinPriceService();

  const envWindow = Number(process.env.PUBLIC_PRICE_RATE_LIMIT_WINDOW_MS);
  const windowMs =
    options.marketRateLimitWindowMs ??
    (Number.isFinite(envWindow) && envWindow > 0 ? envWindow : 60_000);

  const envMarketMax = Number(process.env.PUBLIC_PRICE_RATE_LIMIT_MAX);
  const marketMax =
    options.marketRateLimitPerMinute ??
    (Number.isFinite(envMarketMax) && envMarketMax > 0 ? envMarketMax : 60);

  const envBatchMax = Number(process.env.PUBLIC_BATCH_RATE_LIMIT_MAX);
  const batchMax =
    options.batchRateLimitPerMinute ??
    (Number.isFinite(envBatchMax) && envBatchMax > 0 ? envBatchMax : 20);

  const applyMarketLimit =
    typeof options.marketRateLimitPerMinute === 'number' ||
    process.env.NODE_ENV !== 'test';
  const applyBatchLimit =
    typeof options.batchRateLimitPerMinute === 'number' ||
    process.env.NODE_ENV !== 'test';

  const marketLimiter = applyMarketLimit
    ? rateLimit({
        windowMs,
        max: marketMax,
        standardHeaders: true,
        legacyHeaders: false,
        keyGenerator: (req) => req.ip || 'unknown',
        message: {
          error: 'Too many market data requests. Please try again later.',
          code: 'RATE_LIMIT_EXCEEDED',
        },
      })
    : (_req: Request, _res: Response, next: NextFunction) => next();

  const batchLimiter = applyBatchLimit
    ? rateLimit({
        windowMs,
        max: batchMax,
        standardHeaders: true,
        legacyHeaders: false,
        keyGenerator: (req) => req.ip || 'unknown',
        message: {
          error: 'Too many batch market requests. Please try again later.',
          code: 'RATE_LIMIT_EXCEEDED',
        },
      })
    : (_req: Request, _res: Response, next: NextFunction) => next();

  // GET /api/market/prices/health
  router.get('/prices/health', marketLimiter, (_req: Request, res: Response) => {
    const eodhd = getEodhd();
    res.json({
      status: 'ok',
      service: 'EODHD Price Service',
      configured: Boolean(eodhd.getApiToken()),
      timestamp: new Date().toISOString(),
    });
  });

  // GET /api/market/search?q=<string>
  router.get('/search', marketLimiter, async (req: Request, res: Response) => {
    try {
      const rawQ = req.query.q;
      const query = typeof rawQ === 'string' ? rawQ.trim() : '';
      if (query.length < 2) {
        res.status(400).json({
          error: 'Query parameter "q" is required and must be at least 2 characters',
          code: 'INVALID_QUERY',
        });
        return;
      }

      const results = await getEodhd().searchSymbols(query);
      res.json({
        provider: 'eodhd',
        results,
      });
    } catch (error) {
      sendMarketError(res, error, 'Failed to search symbols');
    }
  });

  async function handleCurrentQuote(req: Request, res: Response): Promise<void> {
    try {
      const symbol = req.params.symbol;
      if (!symbol || !symbol.trim()) {
        res.status(400).json({
          error: 'Symbol parameter is required',
          code: 'INVALID_SYMBOL',
        });
        return;
      }

      const rawCurrency = req.query.currency;
      const currency =
        typeof rawCurrency === 'string' && rawCurrency.trim()
          ? rawCurrency.trim().toUpperCase()
          : undefined;

      const priceData = await getEodhd().getCurrentPrice(
        symbol,
        currency ? { currency } : {}
      );

      res.json({
        ...priceData,
        provider: 'eodhd',
      });
    } catch (error) {
      sendMarketError(res, error, 'Failed to fetch current price');
    }
  }

  // Fixed /prices/* routes BEFORE /prices/:symbol
  router.get('/prices/current/:symbol', marketLimiter, handleCurrentQuote);
  router.get('/prices/quote/:symbol', marketLimiter, handleCurrentQuote);

  // GET /api/market/prices/metal/:symbol?currency=CHF
  router.get('/prices/metal/:symbol', marketLimiter, async (req: Request, res: Response) => {
    try {
      const raw = String(req.params.symbol || '').trim().toLowerCase();
      const baseMetal = METAL_ALIASES[raw];

      if (!baseMetal) {
        res.status(400).json({
          error:
            'Unsupported metal symbol. Expected XAU, XAG, XPT, XPD, gold, silver, platinum, or palladium.',
          code: 'INVALID_METAL',
        });
        return;
      }

      const rawCurrency = req.query.currency;
      const targetCurrency =
        typeof rawCurrency === 'string' && rawCurrency.trim()
          ? rawCurrency.trim().toUpperCase()
          : 'CHF';

      const priceData = await getEodhd().getCurrentPrice(baseMetal, {
        currency: targetCurrency,
      });

      res.json({
        ...priceData,
        metal: baseMetal,
        provider: 'eodhd',
      });
    } catch (error) {
      sendMarketError(res, error, 'Failed to fetch metal spot price');
    }
  });

  async function handlePriceWithPerformance(req: Request, res: Response): Promise<void> {
    try {
      const symbol = req.params.symbol;
      if (!symbol || !symbol.trim()) {
        res.status(400).json({
          error: 'Symbol parameter is required',
          code: 'INVALID_SYMBOL',
        });
        return;
      }

      const priceData = await getEodhd().getCurrentPriceWithPerformance(symbol);
      res.json({
        ...priceData,
        provider: 'eodhd',
      });
    } catch (error) {
      sendMarketError(res, error, 'Failed to fetch price with performance');
    }
  }

  router.get('/prices/performance/:symbol', marketLimiter, handlePriceWithPerformance);
  router.get(
    '/prices/price-with-performance/:symbol',
    marketLimiter,
    handlePriceWithPerformance
  );

  // GET /api/market/prices/historical/:symbol?days=365
  router.get(
    '/prices/historical/:symbol',
    marketLimiter,
    async (req: Request, res: Response) => {
      try {
        const symbol = req.params.symbol;
        if (!symbol || !symbol.trim()) {
          res.status(400).json({
            error: 'Symbol parameter is required',
            code: 'INVALID_SYMBOL',
          });
          return;
        }

        const rawDays = typeof req.query.days === 'string' ? req.query.days : '365';
        const parsedDays = Number.parseInt(rawDays, 10);
        const days = Number.isFinite(parsedDays)
          ? Math.max(1, Math.min(3650, parsedDays))
          : 365;

        const historicalData = await getEodhd().getHistoricalPrices(symbol, days);
        res.json({
          symbol,
          days,
          provider: 'eodhd',
          data: historicalData,
        });
      } catch (error) {
        sendMarketError(res, error, 'Failed to fetch historical prices');
      }
    }
  );

  // POST /api/market/prices/batch
  router.post('/prices/batch', batchLimiter, async (req: Request, res: Response) => {
    try {
      const { symbols } = (req.body ?? {}) as { symbols?: unknown };

      if (!Array.isArray(symbols) || symbols.length === 0) {
        res.status(400).json({
          error: 'Symbols array is required and must not be empty',
          code: 'INVALID_BATCH',
        });
        return;
      }

      if (symbols.length > 100) {
        res.status(400).json({
          error: 'Maximum 100 symbols allowed per batch request',
          code: 'INVALID_BATCH',
        });
        return;
      }

      const validSymbols = symbols
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .map((s) => s.trim());

      if (validSymbols.length === 0) {
        res.status(400).json({
          error: 'Symbols array must contain valid symbol strings',
          code: 'INVALID_BATCH',
        });
        return;
      }

      const results = await getEodhd().getBatchPrices(validSymbols);
      res.json({
        success: true,
        provider: 'eodhd',
        requested: validSymbols.length,
        fetched: results.length,
        data: results,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      sendMarketError(res, error, 'Failed to fetch batch prices');
    }
  });

  // POST /api/market/prices/batch-with-performance
  router.post(
    '/prices/batch-with-performance',
    batchLimiter,
    async (req: Request, res: Response) => {
      try {
        const { symbols } = (req.body ?? {}) as { symbols?: unknown };

        if (!Array.isArray(symbols) || symbols.length === 0) {
          res.status(400).json({
            error: 'Symbols array is required and must not be empty',
            code: 'INVALID_BATCH',
          });
          return;
        }

        if (symbols.length > 100) {
          res.status(400).json({
            error: 'Maximum 100 symbols allowed per batch request',
            code: 'INVALID_BATCH',
          });
          return;
        }

        const validSymbols = symbols
          .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          .map((s) => s.trim());

        if (validSymbols.length === 0) {
          res.status(400).json({
            error: 'Symbols array must contain valid symbol strings',
            code: 'INVALID_BATCH',
          });
          return;
        }

        const results = await getEodhd().getBatchPricesWithPerformance(validSymbols);
        res.json({
          success: true,
          provider: 'eodhd',
          requested: validSymbols.length,
          fetched: results.length,
          data: results,
          timestamp: new Date().toISOString(),
        });
      } catch (error) {
        sendMarketError(res, error, 'Failed to fetch batch prices with performance');
      }
    }
  );

  // Parameterized /prices/:symbol alias registered AFTER all fixed /prices/* routes
  router.get('/prices/:symbol', marketLimiter, handleCurrentQuote);

  // GET /api/market/fx
  router.get('/fx', marketLimiter, async (_req: Request, res: Response) => {
    try {
      const snapshot = await getFx().getExchangeRatesSnapshot();
      res.json({
        message: 'Exchange rates retrieved successfully',
        baseCurrency: snapshot.baseCurrency,
        rates: snapshot.rates,
        lastUpdated: snapshot.lastUpdated,
        source: snapshot.source,
      });
    } catch (error) {
      sendMarketError(res, error, 'Exchange rate market data unavailable');
    }
  });

  // GET /api/market/fx/supported
  router.get('/fx/supported', marketLimiter, (_req: Request, res: Response) => {
    const currencies = getFx().getSupportedCurrencies();
    res.json({
      message: 'Supported currencies retrieved successfully',
      currencies,
    });
  });

  // GET /api/market/metals
  router.get('/metals', marketLimiter, async (_req: Request, res: Response) => {
    try {
      const prices = await getMetals().getPreciousMetalsPrices();
      res.json(prices);
    } catch (error) {
      sendMarketError(res, error, 'Precious metals market data unavailable');
    }
  });

  // GET /api/market/bitcoin/price
  router.get('/bitcoin/price', marketLimiter, async (_req: Request, res: Response) => {
    try {
      const priceData = await getBitcoin().getBitcoinPrice();
      res.json({
        message: 'Bitcoin price retrieved successfully',
        data: priceData,
      });
    } catch (error) {
      sendMarketError(res, error, 'Bitcoin market data unavailable');
    }
  });

  // POST /api/market/bitcoin/convert
  router.post('/bitcoin/convert', marketLimiter, async (req: Request, res: Response) => {
    try {
      const { btcAmount, currency = 'CHF' } = (req.body ?? {}) as {
        btcAmount?: unknown;
        currency?: unknown;
      };

      if (typeof btcAmount !== 'number' || !Number.isFinite(btcAmount) || btcAmount <= 0) {
        res.status(400).json({
          error: 'Valid positive btcAmount is required',
          code: 'INVALID_AMOUNT',
        });
        return;
      }

      const targetCurrency =
        typeof currency === 'string' && currency.trim()
          ? currency.trim().toUpperCase()
          : 'CHF';

      const fiatValue = await getBitcoin().convertBtcToFiat(btcAmount, targetCurrency);
      if (fiatValue === null) {
        res.status(503).json({
          error: 'Currency conversion service unavailable',
          code: 'MARKET_DATA_UNAVAILABLE',
          fallbackAllowed: false,
        });
        return;
      }

      res.json({
        message: 'Conversion successful',
        data: {
          btcAmount,
          fiatValue: Math.round(fiatValue * 100) / 100,
          currency: targetCurrency,
          convertedAt: new Date().toISOString(),
        },
      });
    } catch (error) {
      sendMarketError(res, error, 'Bitcoin conversion market data unavailable');
    }
  });

  return router;
}

export default createMarketRouter();
