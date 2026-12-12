import express from 'express';
import { IncomingMessage, ServerResponse } from 'http';
import { Duplex } from 'stream';
import { createApp } from '../app';
import { BoundedTtlCache } from '../utils/boundedCache';
import { EODHDService } from '../services/eodhdService';
import { ExchangeRateService } from '../services/exchangeRateService';
import { MetalPriceService } from '../services/metalPriceService';
import { BitcoinPriceService } from '../services/bitcoinPriceService';

interface TestResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  json: <T = any>() => T;
}

function injectRequest(
  app: express.Express,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  }
): Promise<TestResponse> {
  return new Promise((resolve, reject) => {
    const bodyBuf = options.body ? Buffer.from(options.body, 'utf8') : Buffer.alloc(0);

    const socket = new Duplex({
      read() {},
      write(_chunk, _enc, cb) {
        cb();
      },
    }) as any;
    socket.remoteAddress = '127.0.0.1';
    socket.encrypted = false;

    const req = new IncomingMessage(socket);
    req.method = options.method;
    req.url = options.path;

    const normalizedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(options.headers ?? {})) {
      normalizedHeaders[k.toLowerCase()] = v;
    }
    if (bodyBuf.length > 0 && !normalizedHeaders['content-length']) {
      normalizedHeaders['content-length'] = String(bodyBuf.length);
    }
    req.headers = normalizedHeaders;

    const res = new ServerResponse(req);
    const chunks: Buffer[] = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);

    res.write = ((chunk: any, ...args: any[]) => {
      if (chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      return origWrite(chunk, ...args);
    }) as any;

    res.end = ((chunk?: any, ...args: any[]) => {
      if (chunk && typeof chunk !== 'function') {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      const rawHeaders = res.getHeaders();
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawHeaders)) {
        if (v !== undefined) {
          headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
        }
      }
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      resolve({
        status: res.statusCode,
        headers,
        body: bodyStr,
        json: <T = any>() => JSON.parse(bodyStr) as T,
      });
      return origEnd(chunk, ...args);
    }) as any;

    res.on('error', reject);
    app(req, res);

    if (bodyBuf.length > 0) {
      req.push(bodyBuf);
    }
    req.complete = true;
    req.push(null);
  });
}

function mockJsonResponse(data: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : status === 404 ? 'Not Found' : 'Error',
    json: async () => data,
  } as unknown as Response;
}

describe('BoundedTtlCache', () => {
  it('evicts least-recently-used entries when maxEntries is exceeded', () => {
    const cache = new BoundedTtlCache<number>({ maxEntries: 3 });
    cache.set('a', 1, 60_000);
    cache.set('b', 2, 60_000);
    cache.set('c', 3, 60_000);

    // Touch 'a' so 'b' becomes least-recently-used
    expect(cache.get('a')).toBe(1);

    cache.set('d', 4, 60_000);
    expect(cache.size).toBe(3);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe(1);
    expect(cache.get('c')).toBe(3);
    expect(cache.get('d')).toBe(4);
  });

  it('expires entries based on TTL and deletes them on read', () => {
    const nowSpy = jest.spyOn(Date, 'now');
    nowSpy.mockReturnValue(1_000_000);

    const cache = new BoundedTtlCache<string>({ maxEntries: 5 });
    cache.set('k1', 'v1', 500);
    expect(cache.get('k1')).toBe('v1');

    nowSpy.mockReturnValue(1_000_500);
    expect(cache.get('k1')).toBeUndefined();
    expect(cache.size).toBe(0);

    nowSpy.mockRestore();
  });

  it('deduplicates concurrent in-flight promises and does not poison cache on rejection', async () => {
    const cache = new BoundedTtlCache<string>({ maxEntries: 10 });
    let calls = 0;

    let rejectFirst!: (err: Error) => void;
    const failingLoader = () => {
      calls += 1;
      return new Promise<string>((_res, rej) => {
        rejectFirst = rej;
      });
    };

    const p1 = cache.getOrLoad('key', 60_000, failingLoader);
    const p2 = cache.getOrLoad('key', 60_000, failingLoader);
    expect(p1).toBe(p2);
    expect(calls).toBe(1);
    expect(cache.inFlightCount).toBe(1);

    rejectFirst(new Error('upstream down'));
    await expect(p1).rejects.toThrow('upstream down');
    expect(cache.inFlightCount).toBe(0);
    expect(cache.get('key')).toBeUndefined();

    // Next call retries cleanly
    const result = await cache.getOrLoad('key', 60_000, async () => {
      calls += 1;
      return 'recovered';
    });
    expect(result).toBe('recovered');
    expect(calls).toBe(2);
  });

  it('purges expired entries before evicting valid LRU entries and stays bounded under stress', () => {
    const nowSpy = jest.spyOn(Date, 'now');
    nowSpy.mockReturnValue(10_000);

    const cache = new BoundedTtlCache<number>({ maxEntries: 3 });
    cache.set('exp1', 1, 100); // expires at 10_100
    cache.set('live1', 2, 5_000);
    cache.set('live2', 3, 5_000);

    nowSpy.mockReturnValue(10_200);
    cache.set('live3', 4, 5_000);

    expect(cache.size).toBe(3);
    expect(cache.get('exp1')).toBeUndefined();
    expect(cache.get('live1')).toBe(2);
    expect(cache.get('live2')).toBe(3);
    expect(cache.get('live3')).toBe(4);
    nowSpy.mockRestore();

    const stressCache = new BoundedTtlCache<number>({ maxEntries: 50 });
    for (let i = 0; i < 1000; i++) {
      stressCache.set(`k-${i}`, i, 60_000);
    }
    expect(stressCache.size).toBe(50);
    expect(stressCache.get('k-0')).toBeUndefined();
    expect(stressCache.get('k-999')).toBe(999);
  });

  it('never serves stale expired cache on upstream failure and never poisons cache on concurrent inFlight rejection across market services', async () => {
    const nowSpy = jest.spyOn(Date, 'now');
    nowSpy.mockReturnValue(1_000_000);

    let eodhdShouldFail = false;
    const eodhdFetch = jest.fn(async () => {
      if (eodhdShouldFail) {
        return mockJsonResponse({}, 503);
      }
      return mockJsonResponse({ close: 150.25, timestamp: 1700000000 });
    });
    const eodhd = new EODHDService({
      apiToken: 'tok',
      fetchImpl: eodhdFetch as unknown as typeof fetch,
      cacheTtls: { quote: 1_000 },
    });

    const q1 = await eodhd.getCurrentPrice('AAPL.US');
    expect(q1.price).toBe(150.25);

    // Advance past TTL -> upstream fails -> MUST throw 503, never return stale 150.25
    nowSpy.mockReturnValue(1_002_000);
    eodhdShouldFail = true;
    await expect(eodhd.getCurrentPrice('AAPL.US')).rejects.toThrow(/EODHD/i);

    // Concurrent inFlight rejection on FX, Metals, and BTC must not poison cache and must recover cleanly
    let fxShouldFail = true;
    let fxCalls = 0;
    const fx = new ExchangeRateService({
      apiKey: 'fx-key',
      fetchImpl: (async () => {
        fxCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
        if (fxShouldFail) return mockJsonResponse({}, 503);
        return mockJsonResponse({ result: 'success', conversion_rates: { USD: 1.1 } });
      }) as unknown as typeof fetch,
      eodhdService: new EODHDService({ apiToken: '' }),
      cacheTtlMs: 1_000,
    });

    const [fxR1, fxR2] = await Promise.allSettled([
      fx.getExchangeRatesSnapshot(),
      fx.getExchangeRatesSnapshot(),
    ]);
    expect(fxR1.status).toBe('rejected');
    expect(fxR2.status).toBe('rejected');
    expect(fxCalls).toBe(1);
    expect(fx.cache.inFlightCount).toBe(0);
    expect(fx.cache.size).toBe(0);

    fxShouldFail = false;
    const fxRecovered = await fx.getExchangeRatesSnapshot();
    expect(fxRecovered.rates.CHF).toBe(1);

    // Expire FX cache and fail upstream -> never serves stale
    nowSpy.mockReturnValue(1_004_000);
    fxShouldFail = true;
    await expect(fx.getExchangeRatesSnapshot()).rejects.toThrow(/ExchangeRate/i);

    // Metals & BTC TTL expiry never serve stale
    let metalShouldFail = false;
    const metals = new MetalPriceService({
      apiKey: 'm-key',
      fetchImpl: (async () => {
        if (metalShouldFail) return mockJsonResponse({}, 503);
        return mockJsonResponse({ success: true, rates: { CHF: 2400, USD: 2600, EUR: 2450 } });
      }) as unknown as typeof fetch,
      eodhdService: new EODHDService({ apiToken: '' }),
      cacheTtlMs: 1_000,
    });
    expect((await metals.getPreciousMetalsPrices()).gold?.chf).toBe(2400);
    nowSpy.mockReturnValue(1_006_000);
    metalShouldFail = true;
    await expect(metals.getPreciousMetalsPrices()).rejects.toThrow(/MetalPriceAPI/i);

    let btcShouldFail = false;
    const btc = new BitcoinPriceService({
      fetchImpl: (async () => {
        if (btcShouldFail) return mockJsonResponse({}, 503);
        return mockJsonResponse({ bitcoin: { chf: 88000, usd: 96000 } });
      }) as unknown as typeof fetch,
      eodhdService: new EODHDService({ apiToken: '' }),
      cacheTtlMs: 1_000,
    });
    expect((await btc.getBitcoinPrice()).btc_chf).toBe(88000);
    nowSpy.mockReturnValue(1_008_000);
    btcShouldFail = true;
    await expect(btc.getBitcoinPrice()).rejects.toThrow(/Bitcoin price/i);

    nowSpy.mockRestore();
  });
});

describe('Market Data BFF (/api/market/*)', () => {
  it('serves unauthenticated EODHD search, current quote, GBX->GBP, historical, and batch endpoints', async () => {
    const fetchMock = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      expect(init?.signal).toBeInstanceOf(AbortSignal);

      if (target.includes('/search/AAPL')) {
        return mockJsonResponse([
          {
            Code: 'AAPL',
            Name: 'Apple Inc',
            Exchange: 'US',
            Type: 'Common Stock',
            Currency: 'USD',
            Country: 'USA',
            ISIN: 'US0378331005',
          },
        ]);
      }
      if (target.includes('/real-time/AAPL.US')) {
        return mockJsonResponse({
          code: 'AAPL.US',
          close: 195.5,
          previousClose: 194.0,
          open: 194.2,
          high: 196.1,
          low: 193.8,
          change: 1.5,
          change_p: 0.77,
          volume: 123456,
          timestamp: 1700000000,
        });
      }
      if (target.includes('/search/VOD')) {
        return mockJsonResponse([
          {
            Code: 'VOD',
            Name: 'Vodafone Group',
            Exchange: 'LSE',
            Type: 'Common Stock',
            Currency: 'GBX',
            Country: 'UK',
            ISIN: 'GB00BH4HKS39',
          },
        ]);
      }
      if (target.includes('/real-time/VOD.LSE')) {
        return mockJsonResponse({
          code: 'VOD.LSE',
          close: 7250,
          previousClose: 7200,
          volume: 5000,
          timestamp: 1700000000,
        });
      }
      if (target.includes('/eod/AAPL.US')) {
        return mockJsonResponse([
          {
            date: '2026-01-01',
            open: 180,
            high: 182,
            low: 179,
            close: 181,
            volume: 1000,
            adjusted_close: 181,
          },
        ]);
      }
      return mockJsonResponse({}, 404);
    });

    const eodhdService = new EODHDService({
      apiToken: 'test-eodhd-token',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const app = createApp({ eodhdService });

    const healthRes = await injectRequest(app, {
      method: 'GET',
      path: '/api/market/prices/health',
    });
    expect(healthRes.status).toBe(200);
    expect(healthRes.json()).toMatchObject({
      status: 'ok',
      service: 'EODHD Price Service',
      configured: true,
    });

    const badSearchRes = await injectRequest(app, {
      method: 'GET',
      path: '/api/market/search?q=A',
    });
    expect(badSearchRes.status).toBe(400);
    expect(badSearchRes.json().code).toBe('INVALID_QUERY');

    const searchRes = await injectRequest(app, {
      method: 'GET',
      path: '/api/market/search?q=AAPL',
    });
    expect(searchRes.status).toBe(200);
    expect(searchRes.json()).toMatchObject({
      provider: 'eodhd',
      results: [{ symbol: 'AAPL', exchange: 'US', currency: 'USD' }],
    });

    const quoteRes = await injectRequest(app, {
      method: 'GET',
      path: '/api/market/prices/current/AAPL',
    });
    expect(quoteRes.status).toBe(200);
    expect(quoteRes.json()).toMatchObject({
      symbol: 'AAPL.US',
      price: 195.5,
      currency: 'USD',
      provider: 'eodhd',
    });

    // Alias route /api/market/prices/:symbol
    const aliasRes = await injectRequest(app, {
      method: 'GET',
      path: '/api/market/prices/AAPL.US',
    });
    expect(aliasRes.status).toBe(200);
    expect(aliasRes.json().price).toBe(195.5);

    // GBX -> GBP conversion (/100)
    await injectRequest(app, { method: 'GET', path: '/api/market/search?q=VOD' });
    const vodRes = await injectRequest(app, {
      method: 'GET',
      path: '/api/market/prices/quote/VOD.LSE',
    });
    expect(vodRes.status).toBe(200);
    expect(vodRes.json()).toMatchObject({
      symbol: 'VOD.LSE',
      price: 72.5,
      currency: 'GBP',
    });

    // Performance + historical
    const perfRes = await injectRequest(app, {
      method: 'GET',
      path: '/api/market/prices/performance/AAPL.US',
    });
    expect(perfRes.status).toBe(200);
    expect(perfRes.json()).toMatchObject({
      symbol: 'AAPL.US',
      price: 195.5,
      changePercent365d: expect.any(Number),
    });

    const histRes = await injectRequest(app, {
      method: 'GET',
      path: '/api/market/prices/historical/AAPL.US?days=9999',
    });
    expect(histRes.status).toBe(200);
    expect(histRes.json()).toMatchObject({
      symbol: 'AAPL.US',
      days: 3650,
      provider: 'eodhd',
    });

    // Batch
    const batchRes = await injectRequest(app, {
      method: 'POST',
      path: '/api/market/prices/batch',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ symbols: ['AAPL.US', 'VOD.LSE'] }),
    });
    expect(batchRes.status).toBe(200);
    expect(batchRes.json()).toMatchObject({
      success: true,
      requested: 2,
      fetched: 2,
      provider: 'eodhd',
    });
  });

  it('propagates 404 SYMBOL_NOT_FOUND and 503 MARKET_DATA_UNAVAILABLE with fallbackAllowed: false and zero static fallback', async () => {
    const fetchMock = jest.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.includes('MISSING.US')) {
        return mockJsonResponse({}, 404);
      }
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      throw err;
    });

    const eodhdService = new EODHDService({
      apiToken: 'test-token',
      fetchImpl: fetchMock as unknown as typeof fetch,
      requestTimeoutMs: 10_000,
    });
    const exchangeRateService = new ExchangeRateService({
      apiKey: 'fx-key',
      fetchImpl: fetchMock as unknown as typeof fetch,
      eodhdService,
    });
    const metalPriceService = new MetalPriceService({
      apiKey: 'metal-key',
      fetchImpl: fetchMock as unknown as typeof fetch,
      eodhdService,
    });
    const bitcoinPriceService = new BitcoinPriceService({
      fetchImpl: fetchMock as unknown as typeof fetch,
      eodhdService,
    });

    const app = createApp({
      eodhdService,
      exchangeRateService,
      metalPriceService,
      bitcoinPriceService,
    });

    const notFoundRes = await injectRequest(app, {
      method: 'GET',
      path: '/api/market/prices/current/MISSING.US',
    });
    expect(notFoundRes.status).toBe(404);
    expect(notFoundRes.json()).toMatchObject({
      code: 'SYMBOL_NOT_FOUND',
      fallbackAllowed: false,
    });

    for (const path of [
      '/api/market/prices/current/TIMEOUT.US',
      '/api/market/fx',
      '/api/market/metals',
      '/api/market/bitcoin/price',
    ]) {
      const res = await injectRequest(app, { method: 'GET', path });
      expect(res.status).toBe(503);
      expect(res.json()).toMatchObject({
        code: 'MARKET_DATA_UNAVAILABLE',
        fallbackAllowed: false,
      });
    }
  });

  it('serves FX, Metals, and Bitcoin spot prices with live EODHD fallback, caching, and inFlight deduplication', async () => {
    let fxCalls = 0;
    let metalCalls = 0;
    let btcCalls = 0;

    const eodhdFetch = jest.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.includes('USDCHF.FOREX')) return mockJsonResponse({ close: 0.9 });
      if (target.includes('EURCHF.FOREX')) return mockJsonResponse({ close: 0.96 });
      if (target.includes('GBPCHF.FOREX')) return mockJsonResponse({ close: 1.12 });
      if (target.includes('EURUSD.FOREX')) return mockJsonResponse({ close: 1.07 });
      if (target.includes('XAUUSD.FOREX')) return mockJsonResponse({ close: 2500 });
      if (target.includes('XAGUSD.FOREX')) return mockJsonResponse({ close: 30 });
      if (target.includes('XPTUSD.FOREX')) return mockJsonResponse({ close: 1000 });
      if (target.includes('XPDUSD.FOREX')) return mockJsonResponse({ close: 1100 });
      if (target.includes('BTC-CHF.CC')) return mockJsonResponse({ close: 85000 });
      if (target.includes('BTC-USD.CC')) return mockJsonResponse({ close: 94000 });
      return mockJsonResponse({}, 404);
    });

    const eodhdService = new EODHDService({
      apiToken: 'eodhd-tok',
      fetchImpl: eodhdFetch as unknown as typeof fetch,
    });

    const fxFetch = jest.fn(async () => {
      fxCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return mockJsonResponse({
        result: 'success',
        conversion_rates: { EUR: 1.05, USD: 1.12, GBP: 0.88 },
      });
    });

    const metalFetch = jest.fn(async () => {
      metalCalls += 1;
      return mockJsonResponse({
        success: true,
        rates: { CHF: 2400, USD: 2650, EUR: 2450 },
      });
    });

    const btcFetch = jest.fn(async () => {
      btcCalls += 1;
      return mockJsonResponse({
        bitcoin: {
          chf: 88000,
          usd: 97000,
          eur: 90000,
          gbp: 77000,
        },
      });
    });

    const app = createApp({
      eodhdService,
      exchangeRateService: new ExchangeRateService({
        apiKey: 'fx-key',
        fetchImpl: fxFetch as unknown as typeof fetch,
        eodhdService,
      }),
      metalPriceService: new MetalPriceService({
        apiKey: 'metal-key',
        fetchImpl: metalFetch as unknown as typeof fetch,
        eodhdService,
      }),
      bitcoinPriceService: new BitcoinPriceService({
        fetchImpl: btcFetch as unknown as typeof fetch,
        eodhdService,
      }),
    });

    // Concurrent FX requests share single inFlight promise
    const [fx1, fx2] = await Promise.all([
      injectRequest(app, { method: 'GET', path: '/api/market/fx' }),
      injectRequest(app, { method: 'GET', path: '/api/market/fx' }),
    ]);
    expect(fx1.status).toBe(200);
    expect(fx2.status).toBe(200);
    expect(fxCalls).toBe(1);
    expect(fx1.json()).toMatchObject({
      baseCurrency: 'CHF',
      source: 'live_api',
      rates: { CHF: 1 },
    });

    const supportedFx = await injectRequest(app, {
      method: 'GET',
      path: '/api/market/fx/supported',
    });
    expect(supportedFx.status).toBe(200);
    expect(supportedFx.json().currencies).toContain('CHF');

    // Metals caching
    const m1 = await injectRequest(app, { method: 'GET', path: '/api/market/metals' });
    const m2 = await injectRequest(app, { method: 'GET', path: '/api/market/metals' });
    expect(m1.status).toBe(200);
    expect(m1.json()).toMatchObject({
      source: 'metalpriceapi.com',
      cached: false,
      fallback: false,
      unit: 'per troy ounce',
    });
    expect(m2.json().cached).toBe(true);
    expect(metalCalls).toBe(4); // 4 metals fetched once

    // BTC spot + convert
    const b1 = await injectRequest(app, {
      method: 'GET',
      path: '/api/market/bitcoin/price',
    });
    const b2 = await injectRequest(app, {
      method: 'GET',
      path: '/api/market/bitcoin/price',
    });
    expect(b1.status).toBe(200);
    expect(b1.json().data).toMatchObject({
      btc_chf: 88000,
      source: 'CoinGecko',
      cached: false,
    });
    expect(b2.json().data.cached).toBe(true);
    expect(btcCalls).toBe(1);

    const convRes = await injectRequest(app, {
      method: 'POST',
      path: '/api/market/bitcoin/convert',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ btcAmount: 0.5, currency: 'CHF' }),
    });
    expect(convRes.status).toBe(200);
    expect(convRes.json().data).toMatchObject({
      btcAmount: 0.5,
      fiatValue: 44000,
      currency: 'CHF',
    });

    // Secondary EODHD fallback for metals & BTC when primary APIs fail
    const fallbackApp = createApp({
      eodhdService,
      metalPriceService: new MetalPriceService({
        apiKey: '',
        eodhdService,
      }),
      bitcoinPriceService: new BitcoinPriceService({
        fetchImpl: (async () => mockJsonResponse({}, 502)) as unknown as typeof fetch,
        eodhdService,
      }),
    });
    const mFallback = await injectRequest(fallbackApp, {
      method: 'GET',
      path: '/api/market/metals',
    });
    expect(mFallback.status).toBe(200);
    expect(mFallback.json()).toMatchObject({
      source: 'eodhd',
      fallback: false,
      gold: { chf: 2250, usd: 2500 },
    });

    const bFallback = await injectRequest(fallbackApp, {
      method: 'GET',
      path: '/api/market/bitcoin/price',
    });
    expect(bFallback.status).toBe(200);
    expect(bFallback.json().data).toMatchObject({
      btc_chf: 85000,
      source: 'eodhd',
    });
  });

  it('enforces per-IP rate limiting (429), strict CORS, and excludes legacy routes', async () => {
    const app = createApp({
      eodhdService: new EODHDService({ apiToken: 'tok' }),
      marketRateLimitPerMinute: 2,
      batchRateLimitPerMinute: 1,
    });

    const allowedCors = await injectRequest(app, {
      method: 'GET',
      path: '/api/market/prices/health',
      headers: { origin: 'https://app.stararc.one' },
    });
    expect(allowedCors.status).toBe(200);
    expect(allowedCors.headers['access-control-allow-origin']).toBe(
      'https://app.stararc.one'
    );
    expect(allowedCors.headers['access-control-allow-credentials']).toBeUndefined();

    const blockedCors = await injectRequest(app, {
      method: 'GET',
      path: '/api/market/prices/health',
      headers: { origin: 'https://evil.example.com' },
    });
    expect(blockedCors.headers['access-control-allow-origin']).toBeUndefined();

    // Production mode rejects http://localhost:3000 origin
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const prodLocalBlocked = await injectRequest(app, {
        method: 'GET',
        path: '/api/market/prices/health',
        headers: {
          origin: 'http://localhost:3000',
          'x-forwarded-proto': 'https',
        },
      });
      expect(prodLocalBlocked.headers['access-control-allow-origin']).toBeUndefined();
    } finally {
      process.env.NODE_ENV = prevEnv;
    }

    // 3rd request exceeds marketRateLimitPerMinute: 2
    const rateLimited = await injectRequest(app, {
      method: 'GET',
      path: '/api/market/prices/health',
    });
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.json().code).toBe('RATE_LIMIT_EXCEEDED');

    // Legacy routes must not exist
    const yahooLegacy = await injectRequest(app, {
      method: 'GET',
      path: '/api/stocks/detailed/AAPL',
    });
    expect(yahooLegacy.status).toBe(404);
    expect(yahooLegacy.json().code).toBe('NOT_FOUND');

    const manualUpdateLegacy = await injectRequest(app, {
      method: 'POST',
      path: '/api/precious-metals/manual-update',
    });
    expect(manualUpdateLegacy.status).toBe(404);
    expect(manualUpdateLegacy.json().code).toBe('NOT_FOUND');
  });
});
