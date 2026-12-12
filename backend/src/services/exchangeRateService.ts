import { BoundedTtlCache } from '../utils/boundedCache';
import {
  isMarketDataUnavailableError,
  isTimeoutError,
  MarketDataUnavailableError,
} from '../utils/marketErrors';
import { EODHDService, getEodhdService } from './eodhdService';

export interface ExchangeRatesResult {
  baseCurrency: 'CHF';
  rates: Record<string, number>;
  lastUpdated: string;
  source: 'live_api' | 'eodhd';
}

export interface ExchangeRateServiceOptions {
  apiKey?: string;
  apiUrl?: string;
  fetchImpl?: typeof fetch;
  eodhdService?: EODHDService;
  requestTimeoutMs?: number;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
}

const CACHE_KEY = 'fx:CHF';
const SUPPORTED_CURRENCIES = [
  'CHF',
  'EUR',
  'USD',
  'GBP',
  'JPY',
  'CAD',
  'AUD',
  'CNY',
  'INR',
  'KRW',
  'BTC',
];

export class ExchangeRateService {
  private readonly apiKey?: string;
  private readonly apiUrl?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly eodhdService: EODHDService;
  private readonly requestTimeoutMs: number;
  private readonly cacheTtlMs: number;
  public readonly cache: BoundedTtlCache<ExchangeRatesResult>;

  constructor(options: ExchangeRateServiceOptions = {}) {
    if (options.apiKey !== undefined) {
      this.apiKey = options.apiKey;
    }
    if (options.apiUrl !== undefined) {
      this.apiUrl = options.apiUrl;
    }
    this.fetchImpl = options.fetchImpl || fetch;
    this.eodhdService = options.eodhdService || getEodhdService();
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.cacheTtlMs = options.cacheTtlMs ?? 60 * 60 * 1000;
    this.cache = new BoundedTtlCache<ExchangeRatesResult>({
      maxEntries: options.maxCacheEntries ?? 10,
    });
  }

  getApiKey(): string {
    if (this.apiKey !== undefined) {
      return this.apiKey;
    }
    return process.env.EXCHANGE_RATE_API_KEY || '';
  }

  getApiUrl(): string {
    return (
      this.apiUrl ||
      process.env.EXCHANGE_RATE_API_URL ||
      'https://v6.exchangerate-api.com/v6'
    ).replace(/\/+$/, '');
  }

  clearCache(): void {
    this.cache.clear();
  }

  getSupportedCurrencies(): string[] {
    return [...SUPPORTED_CURRENCIES];
  }

  async fetchRatesFromExchangeRateApi(): Promise<Record<string, number>> {
    const apiKey = this.getApiKey();
    const apiUrl = this.getApiUrl();

    if (
      !apiKey ||
      apiKey === 'your-api-key-here' ||
      apiKey === 'your-exchange-rate-api-key'
    ) {
      throw new MarketDataUnavailableError('ExchangeRate-API key not configured', 503);
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${apiUrl}/${apiKey}/latest/CHF`, {
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      throw new MarketDataUnavailableError(
        isTimeoutError(err)
          ? 'ExchangeRate-API request timed out'
          : `ExchangeRate-API network failure: ${msg}`,
        503
      );
    }

    if (!response.ok) {
      throw new MarketDataUnavailableError(
        `ExchangeRate-API responded with status: ${response.status}`,
        response.status >= 500 ? 502 : 503
      );
    }

    let data: any;
    try {
      data = await response.json();
    } catch {
      throw new MarketDataUnavailableError('Invalid JSON payload from ExchangeRate-API', 502);
    }

    if (data?.result !== 'success' || !data?.conversion_rates) {
      throw new MarketDataUnavailableError(
        `ExchangeRate-API error: ${data?.['error-type'] || 'Invalid payload'}`,
        502
      );
    }

    const fiatCurrencies = ['EUR', 'USD', 'GBP', 'JPY', 'CAD', 'AUD', 'CNY', 'INR', 'KRW'];
    const chfRates: Record<string, number> = { CHF: 1.0 };

    for (const currency of fiatCurrencies) {
      const chfToCurrencyRate = data.conversion_rates[currency];
      if (Number.isFinite(chfToCurrencyRate) && chfToCurrencyRate > 0) {
        chfRates[currency] = 1 / chfToCurrencyRate;
      }
    }

    return chfRates;
  }

  async fetchRatesFromEODHD(): Promise<Record<string, number>> {
    if (!this.eodhdService || !this.eodhdService.getApiToken()) {
      throw new MarketDataUnavailableError('No live exchange rate provider configured', 503);
    }

    const pairs: Array<[string, string]> = [
      ['EUR', 'EURCHF.FOREX'],
      ['USD', 'USDCHF.FOREX'],
      ['GBP', 'GBPCHF.FOREX'],
    ];

    const rates: Record<string, number> = { CHF: 1.0 };
    let fetchedAny = false;

    await Promise.all(
      pairs.map(async ([code, symbol]) => {
        try {
          const quote = await this.eodhdService.getCurrentPrice(symbol);
          if (quote && Number.isFinite(quote.price) && quote.price > 0) {
            rates[code] = quote.price;
            fetchedAny = true;
          }
        } catch {
          // Ignore individual pair failure if others succeed
        }
      })
    );

    if (!fetchedAny) {
      throw new MarketDataUnavailableError('Exchange rate market data unavailable', 503);
    }

    return rates;
  }

  async getExchangeRatesSnapshot(): Promise<ExchangeRatesResult> {
    return this.cache.getOrLoad(CACHE_KEY, this.cacheTtlMs, async () => {
      let rates: Record<string, number>;
      let source: 'live_api' | 'eodhd' = 'live_api';

      try {
        rates = await this.fetchRatesFromExchangeRateApi();
      } catch (apiError: unknown) {
        try {
          rates = await this.fetchRatesFromEODHD();
          source = 'eodhd';
        } catch {
          if (isMarketDataUnavailableError(apiError)) {
            throw apiError;
          }
          const msg = apiError instanceof Error ? apiError.message : 'Unknown error';
          throw new MarketDataUnavailableError(
            `Exchange rates unavailable: ${msg}`,
            503
          );
        }
      }

      return {
        baseCurrency: 'CHF',
        rates,
        lastUpdated: new Date().toISOString(),
        source,
      };
    });
  }

  async getExchangeRates(): Promise<Record<string, number>> {
    const snapshot = await this.getExchangeRatesSnapshot();
    return snapshot.rates;
  }

  async convertToCHF(amount: number, fromCurrency: string): Promise<number> {
    if (!amount || amount === 0) return 0;
    if (fromCurrency === 'CHF') return amount;

    const rates = await this.getExchangeRates();
    const rate = rates[fromCurrency];

    if (rate === undefined || !Number.isFinite(rate) || rate <= 0) {
      throw new MarketDataUnavailableError(
        `Exchange rate unavailable for ${fromCurrency}`,
        503
      );
    }

    return amount * rate;
  }

  async getRate(currency: string): Promise<number> {
    if (currency === 'CHF') return 1.0;

    const rates = await this.getExchangeRates();
    const rate = rates[currency];

    if (rate === undefined || !Number.isFinite(rate) || rate <= 0) {
      throw new MarketDataUnavailableError(
        `Exchange rate unavailable for ${currency}`,
        503
      );
    }

    return rate;
  }
}

let defaultExchangeRateService: ExchangeRateService | null = null;

export function getExchangeRateService(): ExchangeRateService {
  if (!defaultExchangeRateService) {
    defaultExchangeRateService = new ExchangeRateService();
  }
  return defaultExchangeRateService;
}
