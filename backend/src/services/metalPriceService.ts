import { BoundedTtlCache } from '../utils/boundedCache';
import {
  isMarketDataUnavailableError,
  isTimeoutError,
  MarketDataUnavailableError,
} from '../utils/marketErrors';
import { EODHDService, getEodhdService } from './eodhdService';

export interface MetalCurrencyPrices {
  chf: number;
  usd: number;
  eur?: number;
  gbp?: number;
  jpy?: number;
  cad?: number;
  aud?: number;
  cny?: number;
  inr?: number;
  krw?: number;
}

export interface MetalPricesPayload {
  gold?: MetalCurrencyPrices;
  silver?: MetalCurrencyPrices;
  platinum?: MetalCurrencyPrices;
  palladium?: MetalCurrencyPrices;
  unit: 'per troy ounce';
  timestamp: number;
  lastUpdate: string;
  source: 'metalpriceapi.com' | 'eodhd';
  cached: boolean;
  fallback: false;
}

export type MetalCode = 'XAU' | 'XAG' | 'XPT' | 'XPD';
export type MetalName = 'gold' | 'silver' | 'platinum' | 'palladium';

export interface MetalPriceServiceOptions {
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  eodhdService?: EODHDService;
  requestTimeoutMs?: number;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
}

const METAL_NAMES: Record<MetalCode, MetalName> = {
  XAU: 'gold',
  XAG: 'silver',
  XPT: 'platinum',
  XPD: 'palladium',
};

const CACHE_KEY = 'metals:spot:all';

export class MetalPriceService {
  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly eodhdService: EODHDService;
  private readonly requestTimeoutMs: number;
  private readonly cacheTtlMs: number;
  public readonly cache: BoundedTtlCache<MetalPricesPayload>;

  constructor(options: MetalPriceServiceOptions = {}) {
    if (options.apiKey !== undefined) {
      this.apiKey = options.apiKey;
    }
    this.baseUrl = options.baseUrl || 'https://api.metalpriceapi.com/v1/latest';
    this.fetchImpl = options.fetchImpl || fetch;
    this.eodhdService = options.eodhdService || getEodhdService();
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.cacheTtlMs = options.cacheTtlMs ?? 10 * 60 * 1000;
    this.cache = new BoundedTtlCache<MetalPricesPayload>({
      maxEntries: options.maxCacheEntries ?? 10,
    });
  }

  getApiKey(): string {
    if (this.apiKey !== undefined) {
      return this.apiKey;
    }
    return process.env.METAL_PRICE_API_KEY || '';
  }

  clearCache(): void {
    this.cache.clear();
  }

  async fetchSpotPricesFromEODHD(
    metals: MetalCode[] = ['XAU', 'XAG', 'XPT', 'XPD']
  ): Promise<MetalPricesPayload> {
    if (!this.eodhdService.getApiToken()) {
      throw new MarketDataUnavailableError(
        'Neither METAL_PRICE_API_KEY nor EODHD_API_TOKEN is configured',
        503
      );
    }

    const [usdChfQuote, eurUsdQuote] = await Promise.all([
      this.eodhdService.getCurrentPrice('USDCHF.FOREX'),
      this.eodhdService.getCurrentPrice('EURUSD.FOREX').catch(() => null),
    ]);

    const usdChf = usdChfQuote?.price;
    const eurUsd = eurUsdQuote?.price;

    if (!Number.isFinite(usdChf) || usdChf <= 0) {
      throw new MarketDataUnavailableError(
        'Unable to fetch live USD/CHF rate from EODHD',
        503
      );
    }

    const allPrices: Partial<Record<MetalName, MetalCurrencyPrices>> = {};
    for (const metal of metals) {
      const name = METAL_NAMES[metal];
      const usdQuote = await this.eodhdService.getCurrentPrice(`${metal}USD.FOREX`);
      const priceUsd = usdQuote?.price;
      if (!Number.isFinite(priceUsd) || priceUsd <= 0) {
        throw new MarketDataUnavailableError(
          `Unable to fetch live ${metal} price from EODHD`,
          503
        );
      }

      const priceChf = priceUsd * usdChf;
      const priceEur =
        eurUsd !== undefined && Number.isFinite(eurUsd) && eurUsd > 0
          ? priceUsd / eurUsd
          : undefined;

      allPrices[name] = {
        chf: priceChf,
        usd: priceUsd,
        ...(priceEur !== undefined ? { eur: priceEur } : {}),
      };
    }

    return {
      ...allPrices,
      unit: 'per troy ounce',
      timestamp: Date.now(),
      lastUpdate: new Date().toISOString(),
      source: 'eodhd',
      cached: false,
      fallback: false,
    };
  }

  private async fetchFromMetalPriceApi(metals: MetalCode[]): Promise<MetalPricesPayload> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      return this.fetchSpotPricesFromEODHD(metals);
    }

    const currencies = 'CHF,USD,EUR,GBP,JPY,CAD,AUD,CNY,INR,KRW';
    const allPrices: Partial<Record<MetalName, MetalCurrencyPrices>> = {};

    for (const metal of metals) {
      const url = `${this.baseUrl}?api_key=${encodeURIComponent(apiKey)}&base=${metal}&currencies=${currencies}`;
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Unknown error';
        throw new MarketDataUnavailableError(
          isTimeoutError(err)
            ? `MetalPriceAPI request timed out for ${metal}`
            : `MetalPriceAPI network failure for ${metal}: ${msg}`,
          503
        );
      }

      if (!response.ok) {
        throw new MarketDataUnavailableError(
          `MetalPriceAPI request failed for ${metal}: ${response.status} ${response.statusText || ''}`.trim(),
          response.status >= 500 ? 502 : 503
        );
      }

      let data: any;
      try {
        data = await response.json();
      } catch {
        throw new MarketDataUnavailableError(
          `Invalid JSON payload from MetalPriceAPI for ${metal}`,
          502
        );
      }

      if (!data?.success || !data?.rates) {
        const errorMessage = data?.error?.info || data?.error?.message || 'Unknown error';
        throw new MarketDataUnavailableError(
          `MetalPriceAPI error for ${metal}: ${errorMessage}`,
          502
        );
      }

      const metalName = METAL_NAMES[metal];
      allPrices[metalName] = {
        chf: data.rates.CHF,
        usd: data.rates.USD,
        eur: data.rates.EUR,
        gbp: data.rates.GBP,
        jpy: data.rates.JPY,
        cad: data.rates.CAD,
        aud: data.rates.AUD,
        cny: data.rates.CNY,
        inr: data.rates.INR,
        krw: data.rates.KRW,
      };
    }

    return {
      ...allPrices,
      unit: 'per troy ounce',
      timestamp: Date.now(),
      lastUpdate: new Date().toISOString(),
      source: 'metalpriceapi.com',
      cached: false,
      fallback: false,
    };
  }

  async getPreciousMetalsPrices(
    metals: MetalCode[] = ['XAU', 'XAG', 'XPT', 'XPD']
  ): Promise<MetalPricesPayload> {
    const cacheKey = `${CACHE_KEY}:${metals.join(',')}`;
    const existing = this.cache.get(cacheKey);
    if (existing) {
      return {
        ...existing,
        cached: true,
      };
    }

    return this.cache.getOrLoad(cacheKey, this.cacheTtlMs, async () => {
      const apiKey = this.getApiKey();
      if (!apiKey) {
        return this.fetchSpotPricesFromEODHD(metals);
      }

      try {
        return await this.fetchFromMetalPriceApi(metals);
      } catch (primaryError: unknown) {
        if (this.eodhdService.getApiToken()) {
          try {
            return await this.fetchSpotPricesFromEODHD(metals);
          } catch {
            // Fall through to throw primary error
          }
        }
        if (isMarketDataUnavailableError(primaryError)) {
          throw primaryError;
        }
        const msg =
          primaryError instanceof Error ? primaryError.message : 'Unknown error';
        throw new MarketDataUnavailableError(
          `Metal prices unavailable: ${msg}`,
          503
        );
      }
    });
  }
}

let defaultMetalPriceService: MetalPriceService | null = null;

export function getMetalPriceService(): MetalPriceService {
  if (!defaultMetalPriceService) {
    defaultMetalPriceService = new MetalPriceService();
  }
  return defaultMetalPriceService;
}
