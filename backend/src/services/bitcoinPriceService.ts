import { BoundedTtlCache } from '../utils/boundedCache';
import {
  isMarketDataUnavailableError,
  isTimeoutError,
  MarketDataUnavailableError,
} from '../utils/marketErrors';
import { EODHDService, getEodhdService } from './eodhdService';

export interface BitcoinPriceData {
  btc_chf: number;
  btc_usd: number | null;
  btc_eur: number | null;
  btc_gbp: number | null;
  btc_jpy: number | null;
  btc_cad: number | null;
  btc_aud: number | null;
  btc_cny: number | null;
  btc_inr: number | null;
  btc_krw: number | null;
  lastUpdate: string;
  source: 'CoinGecko' | 'eodhd';
  cached: boolean;
}

export interface BitcoinPriceServiceOptions {
  coingeckoApi?: string;
  fetchImpl?: typeof fetch;
  eodhdService?: EODHDService;
  requestTimeoutMs?: number;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
}

const CACHE_KEY = 'btc:spot:fiat';

export class BitcoinPriceService {
  private readonly coingeckoApi: string;
  private readonly fetchImpl: typeof fetch;
  private readonly eodhdService: EODHDService;
  private readonly requestTimeoutMs: number;
  private readonly cacheTtlMs: number;
  public readonly cache: BoundedTtlCache<BitcoinPriceData>;

  constructor(options: BitcoinPriceServiceOptions = {}) {
    this.coingeckoApi = (
      options.coingeckoApi || 'https://api.coingecko.com/api/v3'
    ).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl || fetch;
    this.eodhdService = options.eodhdService || getEodhdService();
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.cacheTtlMs = options.cacheTtlMs ?? 2 * 60 * 1000;
    this.cache = new BoundedTtlCache<BitcoinPriceData>({
      maxEntries: options.maxCacheEntries ?? 10,
    });
  }

  clearCache(): void {
    this.cache.clear();
  }

  async getBitcoinPrice(): Promise<BitcoinPriceData> {
    const existing = this.cache.get(CACHE_KEY);
    if (existing) {
      return {
        ...existing,
        cached: true,
      };
    }

    return this.cache.getOrLoad(CACHE_KEY, this.cacheTtlMs, async () => {
      let primaryError: unknown = null;
      try {
        const response = await this.fetchImpl(
          `${this.coingeckoApi}/simple/price?ids=bitcoin&vs_currencies=chf,usd,eur,gbp,jpy,cad,aud,cny,inr,krw`,
          {
            signal: AbortSignal.timeout(this.requestTimeoutMs),
          }
        );

        if (!response.ok) {
          throw new MarketDataUnavailableError(
            `Bitcoin price API error: ${response.status}`,
            response.status >= 500 ? 502 : 503
          );
        }

        const data: any = await response.json();
        const btc = data?.bitcoin;

        if (!btc || !Number.isFinite(btc.chf)) {
          throw new MarketDataUnavailableError(
            'Invalid Bitcoin price payload from CoinGecko',
            502
          );
        }

        return {
          btc_chf: btc.chf,
          btc_usd: Number.isFinite(btc.usd) ? btc.usd : null,
          btc_eur: Number.isFinite(btc.eur) ? btc.eur : null,
          btc_gbp: Number.isFinite(btc.gbp) ? btc.gbp : null,
          btc_jpy: Number.isFinite(btc.jpy) ? btc.jpy : null,
          btc_cad: Number.isFinite(btc.cad) ? btc.cad : null,
          btc_aud: Number.isFinite(btc.aud) ? btc.aud : null,
          btc_cny: Number.isFinite(btc.cny) ? btc.cny : null,
          btc_inr: Number.isFinite(btc.inr) ? btc.inr : null,
          btc_krw: Number.isFinite(btc.krw) ? btc.krw : null,
          lastUpdate: new Date().toISOString(),
          source: 'CoinGecko',
          cached: false,
        };
      } catch (err: unknown) {
        primaryError = err;
      }

      if (this.eodhdService && this.eodhdService.getApiToken()) {
        try {
          const [chfQuote, usdQuote] = await Promise.all([
            this.eodhdService.getCurrentPrice('BTC-CHF.CC'),
            this.eodhdService.getCurrentPrice('BTC-USD.CC').catch(() => null),
          ]);
          if (chfQuote && Number.isFinite(chfQuote.price)) {
            return {
              btc_chf: chfQuote.price,
              btc_usd: usdQuote && Number.isFinite(usdQuote.price) ? usdQuote.price : null,
              btc_eur: null,
              btc_gbp: null,
              btc_jpy: null,
              btc_cad: null,
              btc_aud: null,
              btc_cny: null,
              btc_inr: null,
              btc_krw: null,
              lastUpdate: chfQuote.timestamp || new Date().toISOString(),
              source: 'eodhd',
              cached: false,
            };
          }
        } catch {
          // Fall through to throw primaryError
        }
      }

      if (isMarketDataUnavailableError(primaryError)) {
        throw primaryError;
      }

      const msg = primaryError instanceof Error ? primaryError.message : 'Unknown error';
      throw new MarketDataUnavailableError(
        isTimeoutError(primaryError)
          ? 'Bitcoin price upstream request timed out'
          : `Bitcoin price API unavailable: ${msg}`,
        503
      );
    });
  }

  async convertBtcToFiat(btcAmount: number, currency = 'CHF'): Promise<number | null> {
    const price = await this.getBitcoinPrice();
    if (!price) return null;

    const key = `btc_${currency.toLowerCase()}` as keyof BitcoinPriceData;
    const rate = price[key];
    if (typeof rate !== 'number' || !Number.isFinite(rate)) {
      return null;
    }

    return btcAmount * rate;
  }
}

let defaultBitcoinPriceService: BitcoinPriceService | null = null;

export function getBitcoinPriceService(): BitcoinPriceService {
  if (!defaultBitcoinPriceService) {
    defaultBitcoinPriceService = new BitcoinPriceService();
  }
  return defaultBitcoinPriceService;
}
