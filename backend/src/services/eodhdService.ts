import { BoundedTtlCache } from '../utils/boundedCache';
import {
  isMarketDataUnavailableError,
  isTimeoutError,
  MarketDataUnavailableError,
  SymbolNotFoundError,
} from '../utils/marketErrors';

export interface EodhdSearchResult {
  symbol: string;
  code: string;
  name: string;
  exchange: string;
  type: string;
  currency: string;
  country: string;
  isin: string | null;
}

export interface EodhdQuote {
  symbol: string;
  price: number;
  currency: string;
  exchange: string;
  lastUpdated: string;
  source: 'eodhd';
  dataType: 'realtime';
  open: number | null;
  high: number | null;
  low: number | null;
  previousClose: number | null;
  change: number | null;
  changePercent: number | null;
  volume: number;
  timestamp: string;
  derivedFrom?: string[];
}

export interface EodhdPriceWithPerformance extends EodhdQuote {
  change24h?: number;
  changePercent24h?: number;
  change7d?: number;
  changePercent7d?: number;
  change30d?: number;
  changePercent30d?: number;
  change180d?: number;
  changePercent180d?: number;
  change365d?: number;
  changePercent365d?: number;
}

export interface EodhdHistoricalPoint {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  adjustedClose: number;
}

interface SymbolMetadataEntry {
  currency: string;
  rawCurrency: string;
  exchange: string;
  name: string;
  type: string;
  country: string;
  isin: string | null;
}

export interface EodhdServiceOptions {
  baseUrl?: string;
  apiToken?: string;
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
  maxCacheEntries?: number;
  maxSymbolMetadataEntries?: number;
  cacheTtls?: Partial<{
    search: number;
    quote: number;
    historical: number;
    symbol: number;
  }>;
}

interface CrossPairLegs {
  base: string;
  fx: string;
  currency: string;
  symbol: string;
}

export class EODHDService {
  private readonly baseUrl: string;
  private readonly apiToken: string;
  private readonly fetchImpl: typeof fetch;
  public readonly requestTimeoutMs: number;
  public readonly cache: BoundedTtlCache<any>;
  public readonly symbolMetadata: BoundedTtlCache<SymbolMetadataEntry>;
  private readonly cacheTtls: {
    search: number;
    quote: number;
    historical: number;
    symbol: number;
  };

  constructor(options: EodhdServiceOptions = {}) {
    this.baseUrl = (options.baseUrl || 'https://eodhd.com/api').replace(/\/+$/, '');
    this.apiToken =
      options.apiToken !== undefined
        ? options.apiToken
        : process.env.EODHD_API_TOKEN || process.env.EODHD_API_KEY || '';
    this.fetchImpl = options.fetchImpl || fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.cache = new BoundedTtlCache<any>({
      maxEntries: options.maxCacheEntries ?? 1000,
    });
    this.symbolMetadata = new BoundedTtlCache<SymbolMetadataEntry>({
      maxEntries: options.maxSymbolMetadataEntries ?? 500,
    });
    this.cacheTtls = {
      search: 120_000,
      quote: 60_000,
      historical: 300_000,
      symbol: 3_600_000,
      ...(options.cacheTtls || {}),
    };
  }

  getApiToken(): string {
    if (this.apiToken) {
      return this.apiToken;
    }
    return process.env.EODHD_API_TOKEN || process.env.EODHD_API_KEY || '';
  }

  clearCache(): void {
    this.cache.clear();
    this.symbolMetadata.clear();
  }

  async cached<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
    return this.cache.getOrLoad(key, ttlMs, fn);
  }

  async fetchJson<T = any>(
    endpoint: string,
    params: Record<string, string> = {},
    timeoutMs: number = this.requestTimeoutMs
  ): Promise<T> {
    const token = this.getApiToken();
    if (!token) {
      throw new MarketDataUnavailableError('EODHD API token not configured', 503);
    }

    const searchParams = new URLSearchParams({
      ...params,
      api_token: token,
      fmt: 'json',
    });
    const url = `${this.baseUrl}/${endpoint}?${searchParams.toString()}`;

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        headers: {
          'User-Agent': 'StarArc-BFF/1.0',
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error: unknown) {
      if (isMarketDataUnavailableError(error)) {
        throw error;
      }
      const message = error instanceof Error ? error.message : 'Unknown error';
      throw new MarketDataUnavailableError(
        isTimeoutError(error)
          ? `EODHD upstream request timed out for ${endpoint}`
          : `EODHD upstream network failure for ${endpoint}: ${message}`,
        503
      );
    }

    if (!response.ok) {
      if (response.status === 404) {
        throw new SymbolNotFoundError(`Symbol not found at EODHD (${endpoint})`, endpoint);
      }
      if ([401, 402, 403, 429].includes(response.status)) {
        throw new MarketDataUnavailableError(
          `EODHD API unavailable (${response.status} ${response.statusText || ''})`.trim(),
          503
        );
      }
      if (response.status >= 500) {
        throw new MarketDataUnavailableError(
          `EODHD upstream error (${response.status} ${response.statusText || ''})`.trim(),
          502
        );
      }
      throw new MarketDataUnavailableError(
        `EODHD API error (${response.status} ${response.statusText || ''})`.trim(),
        502
      );
    }

    try {
      return (await response.json()) as T;
    } catch {
      throw new MarketDataUnavailableError(
        `Invalid JSON payload from EODHD for ${endpoint}`,
        502
      );
    }
  }

  normalizeSpecialSymbol(rawSymbol: string): string | null {
    if (!rawSymbol || typeof rawSymbol !== 'string') {
      return null;
    }
    const cleaned = rawSymbol.trim().toUpperCase();
    const compact = cleaned.replace(/[\s/_-]+/g, '');

    const specialMap: Record<string, string> = {
      XAU: 'XAUUSD.FOREX',
      GOLD: 'XAUUSD.FOREX',
      XAUUSD: 'XAUUSD.FOREX',
      'XAUUSD.FOREX': 'XAUUSD.FOREX',
      XAUCHF: 'XAUCHF.FOREX',
      'XAUCHF.FOREX': 'XAUCHF.FOREX',
      XAUEUR: 'XAUEUR.FOREX',
      'XAUEUR.FOREX': 'XAUEUR.FOREX',
      XAG: 'XAGUSD.FOREX',
      SILVER: 'XAGUSD.FOREX',
      XAGUSD: 'XAGUSD.FOREX',
      'XAGUSD.FOREX': 'XAGUSD.FOREX',
      XAGCHF: 'XAGCHF.FOREX',
      'XAGCHF.FOREX': 'XAGCHF.FOREX',
      XAGEUR: 'XAGEUR.FOREX',
      'XAGEUR.FOREX': 'XAGEUR.FOREX',
      XPT: 'XPTUSD.FOREX',
      PLATINUM: 'XPTUSD.FOREX',
      XPTUSD: 'XPTUSD.FOREX',
      'XPTUSD.FOREX': 'XPTUSD.FOREX',
      XPTCHF: 'XPTCHF.FOREX',
      'XPTCHF.FOREX': 'XPTCHF.FOREX',
      XPTEUR: 'XPTEUR.FOREX',
      'XPTEUR.FOREX': 'XPTEUR.FOREX',
      XPD: 'XPDUSD.FOREX',
      PALLADIUM: 'XPDUSD.FOREX',
      XPDUSD: 'XPDUSD.FOREX',
      'XPDUSD.FOREX': 'XPDUSD.FOREX',
      XPDCHF: 'XPDCHF.FOREX',
      'XPDCHF.FOREX': 'XPDCHF.FOREX',
      XPDEUR: 'XPDEUR.FOREX',
      'XPDEUR.FOREX': 'XPDEUR.FOREX',
      USDCHF: 'USDCHF.FOREX',
      'USDCHF.FOREX': 'USDCHF.FOREX',
      EURCHF: 'EURCHF.FOREX',
      'EURCHF.FOREX': 'EURCHF.FOREX',
      EURUSD: 'EURUSD.FOREX',
      'EURUSD.FOREX': 'EURUSD.FOREX',
      GBPCHF: 'GBPCHF.FOREX',
      'GBPCHF.FOREX': 'GBPCHF.FOREX',
      BTC: 'BTC-USD.CC',
      BTCUSD: 'BTC-USD.CC',
      'BTCUSD.CC': 'BTC-USD.CC',
      BTCCHF: 'BTC-CHF.CC',
      'BTCCHF.CC': 'BTC-CHF.CC',
      BTCEUR: 'BTC-EUR.CC',
      'BTCEUR.CC': 'BTC-EUR.CC',
      ETH: 'ETH-USD.CC',
      ETHUSD: 'ETH-USD.CC',
      'ETHUSD.CC': 'ETH-USD.CC',
      ETHCHF: 'ETH-CHF.CC',
      'ETHCHF.CC': 'ETH-CHF.CC',
      SOL: 'SOL-USD.CC',
      SOLUSD: 'SOL-USD.CC',
      'SOLUSD.CC': 'SOL-USD.CC',
      SOLCHF: 'SOL-CHF.CC',
      'SOLCHF.CC': 'SOL-CHF.CC',
      ADA: 'ADA-USD.CC',
      ADAUSD: 'ADA-USD.CC',
      XRP: 'XRP-USD.CC',
      XRPUSD: 'XRP-USD.CC',
    };

    return specialMap[cleaned] ?? specialMap[compact] ?? null;
  }

  formatSymbol(symbol: string): string {
    const special = this.normalizeSpecialSymbol(symbol);
    if (special) {
      return special;
    }
    if (symbol.includes('.')) {
      return symbol;
    }
    return `${symbol}.US`;
  }

  extractRawPrice(data: any): number | null {
    if (!data || typeof data !== 'object' || data.code === 'error') {
      return null;
    }
    const candidates = [data.close, data.previousClose, data.last];
    for (const candidate of candidates) {
      if (candidate !== null && candidate !== undefined && candidate !== 'NA') {
        const parsed = Number.parseFloat(String(candidate));
        if (Number.isFinite(parsed)) {
          return parsed;
        }
      }
    }
    return null;
  }

  async findBestSymbol(originalSymbol: string): Promise<string> {
    if (!originalSymbol || typeof originalSymbol !== 'string') {
      throw new SymbolNotFoundError('Invalid symbol', originalSymbol);
    }

    const trimmed = originalSymbol.trim();
    if (!trimmed) {
      throw new SymbolNotFoundError('Invalid symbol', originalSymbol);
    }

    const special = this.normalizeSpecialSymbol(trimmed);
    if (special) {
      return special;
    }

    if (trimmed.includes('.')) {
      return trimmed.toUpperCase().endsWith('.FOREX') || trimmed.toUpperCase().endsWith('.CC')
        ? trimmed.toUpperCase()
        : trimmed;
    }

    const upper = trimmed.toUpperCase();
    return this.cached(`symbol:${upper}`, this.cacheTtls.symbol, async () => {
      const symbolMappings: Record<string, string[]> = {
        P911: ['PAG3.DE', 'P911.DE'],
        BMW: ['BMW.DE'],
        SAP: ['SAP.DE'],
        ASML: ['ASML.AS'],
        NESN: ['NESN.SW'],
        SQN: ['SQN.SW'],
        UBS: ['UBSG.SW'],
        CS: ['CSGN.SW'],
        ROG: ['ROG.SW'],
        NOVN: ['NOVN.SW'],
        ABB: ['ABBN.SW'],
      };

      const mapped = symbolMappings[upper];
      if (mapped) {
        let firstNonErrorMapped: string | null = null;
        for (const mappedSymbol of mapped) {
          const testData = await this.testSymbolExists(mappedSymbol);
          if (testData) {
            return mappedSymbol;
          }
          if (!firstNonErrorMapped) {
            try {
              const rawPayload = await this.fetchRealTimePayload(mappedSymbol);
              if (rawPayload && typeof rawPayload === 'object' && rawPayload.code !== 'error') {
                firstNonErrorMapped = mappedSymbol;
              }
            } catch (err: unknown) {
              if (isMarketDataUnavailableError(err)) {
                throw err;
              }
            }
          }
        }
        if (firstNonErrorMapped) {
          return firstNonErrorMapped;
        }
      }

      const preferredExchanges = [
        'US',
        'SW',
        'DE',
        'XETRA',
        'L',
        'LSE',
        'PA',
        'AS',
        'TO',
        'V',
        'CC',
        'FOREX',
      ];
      try {
        const searchResults = await this.searchSymbols(trimmed);
        if (Array.isArray(searchResults) && searchResults.length > 0) {
          const exactMatches = searchResults.filter(
            (r) => r.symbol && r.symbol.toUpperCase() === upper && r.exchange
          );
          if (exactMatches.length > 0) {
            exactMatches.sort((a, b) => {
              const idxA = preferredExchanges.indexOf(a.exchange.toUpperCase());
              const idxB = preferredExchanges.indexOf(b.exchange.toUpperCase());
              return (idxA === -1 ? 999 : idxA) - (idxB === -1 ? 999 : idxB);
            });
            const best = exactMatches[0];
            if (best) {
              return `${best.symbol}.${best.exchange}`;
            }
          }
        }
      } catch (searchError: unknown) {
        if (isMarketDataUnavailableError(searchError)) {
          throw searchError;
        }
      }

      const exchanges = ['US', 'DE', 'SW', 'L', 'PA', 'TO', 'V'];
      for (const exchange of exchanges) {
        const testSymbol = `${upper}.${exchange}`;
        const testData = await this.testSymbolExists(testSymbol);
        if (testData) {
          return testSymbol;
        }
      }

      if (mapped && mapped[0]) {
        return mapped[0];
      }

      return `${upper}.US`;
    });
  }

  async testSymbolExists(symbol: string): Promise<any | false> {
    try {
      const data = await this.fetchRealTimePayload(symbol);
      const price = this.extractRawPrice(data);
      if (price !== null) {
        return data;
      }
      return false;
    } catch (error: unknown) {
      if (isMarketDataUnavailableError(error)) {
        throw error;
      }
      return false;
    }
  }

  async fetchRealTimePayload(formattedSymbol: string): Promise<any> {
    return this.cached(`rt:${formattedSymbol}`, this.cacheTtls.quote, async () => {
      return this.fetchJson(`real-time/${encodeURIComponent(formattedSymbol)}`);
    });
  }

  async suggestAlternativeSymbols(originalSymbol: string): Promise<string[]> {
    try {
      const searchResults = await this.searchSymbols(originalSymbol);
      return searchResults.slice(0, 3).map((result) => result.symbol);
    } catch {
      return [];
    }
  }

  async searchSymbols(query: string): Promise<EodhdSearchResult[]> {
    const cleanQuery = String(query || '').trim();
    if (!cleanQuery) {
      return [];
    }

    return this.cached(`search:${cleanQuery.toUpperCase()}`, this.cacheTtls.search, async () => {
      const data = await this.fetchJson<any[]>(
        `search/${encodeURIComponent(cleanQuery)}`,
        {},
        this.requestTimeoutMs
      );

      const results: EodhdSearchResult[] = Array.isArray(data)
        ? data.map((item) => {
            const rawCurrency = item.Currency || 'USD';
            const currency = rawCurrency === 'GBX' ? 'GBP' : rawCurrency;
            const fullSymbol =
              item.Code && item.Exchange ? `${item.Code}.${item.Exchange}` : item.Code;

            if (fullSymbol) {
              this.symbolMetadata.set(
                fullSymbol.toUpperCase(),
                {
                  currency,
                  rawCurrency,
                  exchange: item.Exchange || '',
                  name: item.Name || '',
                  type: item.Type || '',
                  country: item.Country || '',
                  isin: item.ISIN || null,
                },
                this.cacheTtls.symbol
              );
            }

            return {
              symbol: item.Code || '',
              code: item.Code || '',
              name: item.Name || '',
              exchange: item.Exchange || '',
              type: item.Type || '',
              currency,
              country: item.Country || '',
              isin: item.ISIN || null,
            };
          })
        : [];

      return results;
    });
  }

  async getCurrencyForSymbol(formattedSymbol: string): Promise<string> {
    const meta = this.symbolMetadata.get(formattedSymbol.toUpperCase());
    if (meta && meta.rawCurrency) {
      return meta.rawCurrency;
    }

    const parts = formattedSymbol.split('.');
    const exchange = parts[1] || 'US';
    const inferred = this.determineCurrency(exchange, formattedSymbol);
    if (inferred) {
      return inferred;
    }

    try {
      const baseCode = parts[0] || formattedSymbol;
      const results = await this.searchSymbols(baseCode);
      const exactMatch = results.find(
        (r) => `${r.symbol}.${r.exchange}`.toUpperCase() === formattedSymbol.toUpperCase()
      );
      if (exactMatch && exactMatch.currency) {
        return exactMatch.currency;
      }
    } catch {
      // Fall through to USD
    }
    return 'USD';
  }

  getCrossPairLegs(
    formattedSymbol: string,
    targetCurrency: string | null = null
  ): CrossPairLegs | null {
    const upper = formattedSymbol.toUpperCase();
    const desired = targetCurrency ? targetCurrency.toUpperCase() : null;

    if (upper === 'XAUCHF.FOREX' || (upper === 'XAUUSD.FOREX' && desired === 'CHF')) {
      return { base: 'XAUUSD.FOREX', fx: 'USDCHF.FOREX', currency: 'CHF', symbol: 'XAUCHF.FOREX' };
    }
    if (upper === 'XAGCHF.FOREX' || (upper === 'XAGUSD.FOREX' && desired === 'CHF')) {
      return { base: 'XAGUSD.FOREX', fx: 'USDCHF.FOREX', currency: 'CHF', symbol: 'XAGCHF.FOREX' };
    }
    if (upper === 'XPTCHF.FOREX' || (upper === 'XPTUSD.FOREX' && desired === 'CHF')) {
      return { base: 'XPTUSD.FOREX', fx: 'USDCHF.FOREX', currency: 'CHF', symbol: 'XPTCHF.FOREX' };
    }
    if (upper === 'XPDCHF.FOREX' || (upper === 'XPDUSD.FOREX' && desired === 'CHF')) {
      return { base: 'XPDUSD.FOREX', fx: 'USDCHF.FOREX', currency: 'CHF', symbol: 'XPDCHF.FOREX' };
    }
    if (upper === 'BTC-CHF.CC' || (upper === 'BTC-USD.CC' && desired === 'CHF')) {
      return { base: 'BTC-USD.CC', fx: 'USDCHF.FOREX', currency: 'CHF', symbol: 'BTC-CHF.CC' };
    }
    if (upper === 'ETH-CHF.CC' || (upper === 'ETH-USD.CC' && desired === 'CHF')) {
      return { base: 'ETH-USD.CC', fx: 'USDCHF.FOREX', currency: 'CHF', symbol: 'ETH-CHF.CC' };
    }
    if (upper === 'SOL-CHF.CC' || (upper === 'SOL-USD.CC' && desired === 'CHF')) {
      return { base: 'SOL-USD.CC', fx: 'USDCHF.FOREX', currency: 'CHF', symbol: 'SOL-CHF.CC' };
    }
    return null;
  }

  async getCurrentPrice(
    symbol: string,
    options: { currency?: string } = {}
  ): Promise<EodhdQuote> {
    const requestedCurrency = options.currency ? String(options.currency).toUpperCase() : null;
    let formattedSymbol = await this.findBestSymbol(symbol);

    if (requestedCurrency === 'CHF') {
      if (formattedSymbol === 'XAUUSD.FOREX') formattedSymbol = 'XAUCHF.FOREX';
      else if (formattedSymbol === 'XAGUSD.FOREX') formattedSymbol = 'XAGCHF.FOREX';
      else if (formattedSymbol === 'XPTUSD.FOREX') formattedSymbol = 'XPTCHF.FOREX';
      else if (formattedSymbol === 'XPDUSD.FOREX') formattedSymbol = 'XPDCHF.FOREX';
      else if (formattedSymbol === 'BTC-USD.CC') formattedSymbol = 'BTC-CHF.CC';
      else if (formattedSymbol === 'ETH-USD.CC') formattedSymbol = 'ETH-CHF.CC';
      else if (formattedSymbol === 'SOL-USD.CC') formattedSymbol = 'SOL-CHF.CC';
    }

    const cacheKey = `quote:${formattedSymbol}:${requestedCurrency || 'NATIVE'}`;
    return this.cached(cacheKey, this.cacheTtls.quote, async () => {
      const crossLegs = this.getCrossPairLegs(formattedSymbol, requestedCurrency);

      let data: any = null;
      let rawPrice: number | null = null;
      let directError: unknown = null;

      try {
        data = await this.fetchRealTimePayload(formattedSymbol);
        rawPrice = this.extractRawPrice(data);
      } catch (err: unknown) {
        directError = err;
        if (!crossLegs) {
          throw err;
        }
      }

      if ((rawPrice === null || directError) && crossLegs) {
        let baseQuote: EodhdQuote;
        let fxQuote: EodhdQuote;
        try {
          [baseQuote, fxQuote] = await Promise.all([
            this.getCurrentPrice(crossLegs.base),
            this.getCurrentPrice(crossLegs.fx),
          ]);
        } catch (legError: unknown) {
          if (isMarketDataUnavailableError(legError)) {
            throw legError;
          }
          const msg = legError instanceof Error ? legError.message : 'Unknown error';
          throw new MarketDataUnavailableError(
            `Unable to derive live cross rate for ${formattedSymbol}: ${msg}`,
            503
          );
        }

        if (
          !baseQuote ||
          !Number.isFinite(baseQuote.price) ||
          !fxQuote ||
          !Number.isFinite(fxQuote.price)
        ) {
          if (directError) {
            throw directError;
          }
          throw new MarketDataUnavailableError(
            `Unable to derive live cross rate for ${formattedSymbol}`,
            503
          );
        }

        const derivedPrice = baseQuote.price * fxQuote.price;
        return {
          symbol: crossLegs.symbol,
          price: derivedPrice,
          currency: crossLegs.currency,
          exchange: crossLegs.symbol.split('.')[1] || 'FOREX',
          lastUpdated: new Date().toISOString(),
          source: 'eodhd',
          dataType: 'realtime',
          derivedFrom: [crossLegs.base, crossLegs.fx],
          open: null,
          high: null,
          low: null,
          previousClose:
            baseQuote.previousClose && fxQuote.previousClose
              ? baseQuote.previousClose * fxQuote.previousClose
              : null,
          change: null,
          changePercent: baseQuote.changePercent ?? null,
          volume: 0,
          timestamp: baseQuote.timestamp || new Date().toISOString(),
        };
      }

      if (rawPrice === null) {
        throw new MarketDataUnavailableError(
          `No valid price found for ${formattedSymbol}`,
          502
        );
      }

      let currency = await this.getCurrencyForSymbol(formattedSymbol);
      let finalPrice = rawPrice;

      if (currency === 'GBX') {
        finalPrice = rawPrice / 100;
        currency = 'GBP';
      }

      if (requestedCurrency && currency !== requestedCurrency) {
        const fxPair = `${currency}${requestedCurrency}.FOREX`;
        try {
          const fxQuote = await this.getCurrentPrice(fxPair);
          if (fxQuote && Number.isFinite(fxQuote.price)) {
            finalPrice = finalPrice * fxQuote.price;
            currency = requestedCurrency;
          }
        } catch (fxError: unknown) {
          if (isMarketDataUnavailableError(fxError)) {
            throw fxError;
          }
          const inversePair = `${requestedCurrency}${currency}.FOREX`;
          try {
            const invQuote = await this.getCurrentPrice(inversePair);
            if (invQuote && Number.isFinite(invQuote.price) && invQuote.price > 0) {
              finalPrice = finalPrice / invQuote.price;
              currency = requestedCurrency;
            }
          } catch (invError: unknown) {
            if (isMarketDataUnavailableError(invError)) {
              throw invError;
            }
            const msg = invError instanceof Error ? invError.message : 'Unknown error';
            throw new MarketDataUnavailableError(
              `Unable to convert ${formattedSymbol} to ${requestedCurrency}: ${msg}`,
              503
            );
          }
        }
      }

      const timestampIso =
        data.timestamp && data.timestamp !== 'NA' && Number.isFinite(Number(data.timestamp))
          ? new Date(Number(data.timestamp) * 1000).toISOString()
          : new Date().toISOString();

      const parsedOpen = Number.parseFloat(String(data.open));
      const parsedHigh = Number.parseFloat(String(data.high));
      const parsedLow = Number.parseFloat(String(data.low));
      const parsedPrev = Number.parseFloat(String(data.previousClose));
      const parsedChange = Number.parseFloat(String(data.change));
      const parsedChangePct = Number.parseFloat(String(data.change_p));

      return {
        symbol: formattedSymbol,
        price: finalPrice,
        currency,
        exchange: formattedSymbol.split('.')[1] || 'US',
        lastUpdated: new Date().toISOString(),
        source: 'eodhd',
        dataType: 'realtime',
        open: Number.isFinite(parsedOpen) ? parsedOpen : null,
        high: Number.isFinite(parsedHigh) ? parsedHigh : null,
        low: Number.isFinite(parsedLow) ? parsedLow : null,
        previousClose: Number.isFinite(parsedPrev) ? parsedPrev : null,
        change: Number.isFinite(parsedChange) ? parsedChange : null,
        changePercent: Number.isFinite(parsedChangePct) ? parsedChangePct : null,
        volume: Number.parseInt(String(data.volume), 10) || 0,
        timestamp: timestampIso,
      };
    });
  }

  async getRealTimePrice(symbol: string): Promise<any | null> {
    try {
      const formattedSymbol = await this.findBestSymbol(symbol);
      return await this.fetchRealTimePayload(formattedSymbol);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`Error fetching real-time data for ${symbol}:`, msg);
      return null;
    }
  }

  async getHistoricalPrices(
    symbol: string,
    daysBack = 365
  ): Promise<EodhdHistoricalPoint[]> {
    const safeDays = Math.max(1, Math.min(3650, Math.floor(daysBack) || 365));
    const formattedSymbol = await this.findBestSymbol(symbol);
    const cacheKey = `historical:${formattedSymbol}:${safeDays}`;

    return this.cached(cacheKey, this.cacheTtls.historical, async () => {
      const endDate = new Date();
      const startDate = new Date();
      startDate.setDate(startDate.getDate() - safeDays);

      const fromDate = startDate.toISOString().split('T')[0] ?? '';
      const toDate = endDate.toISOString().split('T')[0] ?? '';

      const data = await this.fetchJson<any[]>(
        `eod/${encodeURIComponent(formattedSymbol)}`,
        { from: fromDate, to: toDate },
        this.requestTimeoutMs
      );

      if (!Array.isArray(data) || data.length === 0) {
        throw new SymbolNotFoundError(
          `No historical data found for ${formattedSymbol}`,
          formattedSymbol
        );
      }

      return data.map((item) => ({
        date: `${item.date}T00:00:00.000Z`,
        open: Number.parseFloat(String(item.open)),
        high: Number.parseFloat(String(item.high)),
        low: Number.parseFloat(String(item.low)),
        close: Number.parseFloat(String(item.close)),
        volume: Number.parseInt(String(item.volume), 10) || 0,
        adjustedClose: Number.parseFloat(String(item.adjusted_close)),
      }));
    });
  }

  async getCurrentPriceWithPerformance(
    symbol: string
  ): Promise<EodhdPriceWithPerformance> {
    const currentData = await this.getCurrentPrice(symbol);
    let historicalData: EodhdHistoricalPoint[] = [];
    try {
      historicalData = await this.getHistoricalPrices(symbol, 365);
    } catch {
      return currentData;
    }

    if (!historicalData || historicalData.length === 0) {
      return currentData;
    }

    const currentPrice = currentData.price;
    const performance: EodhdPriceWithPerformance = { ...currentData };

    const findClosestPrice = (daysAgo: number): number | null => {
      const targetDate = new Date();
      targetDate.setDate(targetDate.getDate() - daysAgo);
      targetDate.setHours(0, 0, 0, 0);

      let closest: EodhdHistoricalPoint | null = null;
      let minDiff = Infinity;

      for (const point of historicalData) {
        const pointDate = new Date(point.date);
        pointDate.setHours(0, 0, 0, 0);
        const diff = Math.abs(pointDate.getTime() - targetDate.getTime());

        if (diff < minDiff) {
          minDiff = diff;
          closest = point;
        }
      }

      return closest?.close ?? null;
    };

    const periods: Array<[number, '24h' | '7d' | '30d' | '180d' | '365d']> = [
      [1, '24h'],
      [7, '7d'],
      [30, '30d'],
      [180, '180d'],
      [365, '365d'],
    ];

    for (const [days, label] of periods) {
      const pastPrice = findClosestPrice(days);
      if (pastPrice && pastPrice > 0) {
        performance[`change${label}`] = currentPrice - pastPrice;
        performance[`changePercent${label}`] = ((currentPrice - pastPrice) / pastPrice) * 100;
      }
    }

    return performance;
  }

  async getBatchPrices(symbols: string[]): Promise<EodhdQuote[]> {
    const settled = await Promise.allSettled(
      symbols.map((symbol) => this.getCurrentPrice(symbol))
    );

    const allResults: EodhdQuote[] = [];
    let firstUnavailableError: unknown = null;

    for (const result of settled) {
      if (result.status === 'fulfilled') {
        allResults.push(result.value);
      } else if (!firstUnavailableError && isMarketDataUnavailableError(result.reason)) {
        firstUnavailableError = result.reason;
      }
    }

    if (allResults.length === 0 && firstUnavailableError) {
      throw firstUnavailableError;
    }

    return allResults;
  }

  async getBatchPricesWithPerformance(
    symbols: string[]
  ): Promise<EodhdPriceWithPerformance[]> {
    const settled = await Promise.allSettled(
      symbols.map((symbol) => this.getCurrentPriceWithPerformance(symbol))
    );

    const allResults: EodhdPriceWithPerformance[] = [];
    let firstUnavailableError: unknown = null;

    for (const result of settled) {
      if (result.status === 'fulfilled') {
        allResults.push(result.value);
      } else if (!firstUnavailableError && isMarketDataUnavailableError(result.reason)) {
        firstUnavailableError = result.reason;
      }
    }

    if (allResults.length === 0 && firstUnavailableError) {
      throw firstUnavailableError;
    }

    return allResults;
  }

  determineCurrency(exchange: string, symbol = ''): string {
    const upperExchange = String(exchange || '').toUpperCase();
    const upperSymbol = String(symbol || '').toUpperCase();

    if (upperExchange === 'FOREX') {
      const basePair = upperSymbol.split('.')[0] ?? '';
      if (basePair.endsWith('CHF')) return 'CHF';
      if (basePair.endsWith('EUR')) return 'EUR';
      if (basePair.endsWith('GBP')) return 'GBP';
      if (basePair.endsWith('JPY')) return 'JPY';
      if (basePair.endsWith('USD')) return 'USD';
    }

    if (upperExchange === 'CC') {
      const basePair = upperSymbol.split('.')[0] ?? '';
      const parts = basePair.split('-');
      if (parts.length === 2 && parts[1]) {
        return parts[1];
      }
      return 'USD';
    }

    const currencyMap: Record<string, string> = {
      SWX: 'CHF',
      SW: 'CHF',
      EBS: 'CHF',
      XETRA: 'EUR',
      FRA: 'EUR',
      DE: 'EUR',
      PA: 'EUR',
      AS: 'EUR',
      V: 'EUR',
      BR: 'EUR',
      MI: 'EUR',
      MC: 'EUR',
      LSE: 'GBP',
      L: 'GBP',
      US: 'USD',
      NYSE: 'USD',
      NASDAQ: 'USD',
      TSE: 'CAD',
      TSX: 'CAD',
      TO: 'CAD',
      JSE: 'ZAR',
      ASX: 'AUD',
      NSE: 'INR',
      BSE: 'INR',
      HKEX: 'HKD',
      SSE: 'CNY',
      TSE_JP: 'JPY',
    };

    return currencyMap[upperExchange] || 'USD';
  }
}

let defaultEodhdService: EODHDService | null = null;

export function getEodhdService(): EODHDService {
  if (!defaultEodhdService) {
    defaultEodhdService = new EODHDService();
  }
  return defaultEodhdService;
}
