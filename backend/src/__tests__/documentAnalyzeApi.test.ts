import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import os from 'os';
import { IncomingMessage, ServerResponse } from 'http';
import sharp from 'sharp';
import { Duplex } from 'stream';
import { createApp } from '../app';
import {
  DocumentAnalysisService,
  OpenAICompletionClient,
} from '../services/documentAnalysisService';
import { EODHDService } from '../services/eodhdService';
import { PlanJwtService } from '../services/planJwtService';

interface TestResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  json: <T = any>() => T;
}

function injectRawRequest(
  app: express.Express,
  options: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    bodyBuffer?: Buffer;
    remoteAddress?: string;
  }
): Promise<TestResponse> {
  return new Promise((resolve, reject) => {
    const bodyBuf = options.bodyBuffer ?? Buffer.alloc(0);

    const socket = new Duplex({
      read() {},
      write(_chunk, _enc, cb) {
        cb();
      },
    }) as any;
    socket.remoteAddress = options.remoteAddress ?? '127.0.0.1';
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

function buildMultipartForm(options: {
  fields?: Record<string, string>;
  file?: {
    fieldName: string;
    filename: string;
    contentType: string;
    buffer: Buffer;
  };
}): { contentType: string; bodyBuffer: Buffer } {
  const boundary = `----StarArcTestBoundary${crypto.randomBytes(8).toString('hex')}`;
  const parts: Buffer[] = [];

  for (const [name, value] of Object.entries(options.fields ?? {})) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        'utf8'
      )
    );
  }

  if (options.file) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${options.file.fieldName}"; filename="${options.file.filename}"\r\nContent-Type: ${options.file.contentType}\r\n\r\n`,
        'utf8'
      )
    );
    parts.push(options.file.buffer);
    parts.push(Buffer.from('\r\n', 'utf8'));
  }

  parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));

  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    bodyBuffer: Buffer.concat(parts),
  };
}

function createTestPlanJwtService(): PlanJwtService {
  const { privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'sec1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return new PlanJwtService({ privateKeyPem: privateKey, kid: 'test-doc-kid' });
}

async function createSamplePng(): Promise<Buffer> {
  return sharp({
    create: {
      width: 64,
      height: 64,
      channels: 3,
      background: { r: 240, g: 245, b: 250 },
    },
  })
    .png()
    .toBuffer();
}

describe('Stateless Document Scanner Proxy (/api/document/*)', () => {
  it('enforces privacyCheckPassed === "true" before any image decoding or OpenAI call', async () => {
    const createMock = jest.fn();
    const openAiClient: OpenAICompletionClient = {
      chat: { completions: { create: createMock } },
    };
    const app = createApp({
      documentAnalysisService: new DocumentAnalysisService({ openAiClient }),
    });

    const pngBuf = await createSamplePng();
    const form = buildMultipartForm({
      fields: {
        privacyCheckPassed: 'false',
        documentType: 'securities_depot',
      },
      file: {
        fieldName: 'croppedImage',
        filename: 'depot.png',
        contentType: 'image/png',
        buffer: pngBuf,
      },
    });

    const tmpBefore = fs.readdirSync(os.tmpdir()).sort();

    const res = await injectRawRequest(app, {
      method: 'POST',
      path: '/api/document/analyze',
      headers: { 'content-type': form.contentType },
      bodyBuffer: form.bodyBuffer,
    });

    const tmpAfter = fs.readdirSync(os.tmpdir()).sort();
    expect(tmpAfter).toEqual(tmpBefore);

    expect(res.status).toBe(400);
    expect(res.json()).toMatchObject({
      code: 'PRIVACY_CONSENT_REQUIRED',
    });

    // Missing privacyCheckPassed and truthy-like '1' / 'TRUE' must also fail closed
    for (const fields of [
      { documentType: 'securities_depot' } as Record<string, string>,
      { privacyCheckPassed: '1', documentType: 'securities_depot' },
      { privacyCheckPassed: 'TRUE', documentType: 'securities_depot' },
    ]) {
      const f = buildMultipartForm({
        fields,
        file: {
          fieldName: 'croppedImage',
          filename: 'depot.png',
          contentType: 'image/png',
          buffer: pngBuf,
        },
      });
      const r = await injectRawRequest(app, {
        method: 'POST',
        path: '/api/document/analyze',
        headers: { 'content-type': f.contentType },
        bodyBuffer: f.bodyBuffer,
      });
      expect(r.status).toBe(400);
      expect(r.json().code).toBe('PRIVACY_CONSENT_REQUIRED');
    }

    // Invalid documentType returns 400 INVALID_DOCUMENT_TYPE
    const badDocTypeForm = buildMultipartForm({
      fields: {
        privacyCheckPassed: 'true',
        documentType: 'passport_scan',
      },
      file: {
        fieldName: 'croppedImage',
        filename: 'depot.png',
        contentType: 'image/png',
        buffer: pngBuf,
      },
    });
    const badDocTypeRes = await injectRawRequest(app, {
      method: 'POST',
      path: '/api/document/analyze',
      headers: { 'content-type': badDocTypeForm.contentType },
      bodyBuffer: badDocTypeForm.bodyBuffer,
    });
    expect(badDocTypeRes.status).toBe(400);
    expect(badDocTypeRes.json().code).toBe('INVALID_DOCUMENT_TYPE');

    expect(createMock).not.toHaveBeenCalled();
  });

  it('rejects invalid/spoofed magic bytes (PDF/EXE/corrupt JPEG) with 400 INVALID_FILE_TYPE', async () => {
    const createMock = jest.fn();
    const openAiClient: OpenAICompletionClient = {
      chat: { completions: { create: createMock } },
    };
    const app = createApp({
      documentAnalysisService: new DocumentAnalysisService({ openAiClient }),
    });

    // 1. PDF bytes masquerading as image/jpeg
    const pdfForm = buildMultipartForm({
      fields: { privacyCheckPassed: 'true' },
      file: {
        fieldName: 'croppedImage',
        filename: 'fake.jpg',
        contentType: 'image/jpeg',
        buffer: Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj', 'utf8'),
      },
    });
    const pdfRes = await injectRawRequest(app, {
      method: 'POST',
      path: '/api/document/analyze',
      headers: { 'content-type': pdfForm.contentType },
      bodyBuffer: pdfForm.bodyBuffer,
    });
    expect(pdfRes.status).toBe(400);
    expect(pdfRes.json().code).toBe('INVALID_FILE_TYPE');

    // 2. JPEG magic bytes followed by invalid/corrupt image payload
    const corruptForm = buildMultipartForm({
      fields: { privacyCheckPassed: 'true' },
      file: {
        fieldName: 'croppedImage',
        filename: 'corrupt.jpg',
        contentType: 'image/jpeg',
        buffer: Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x11, 0x22, 0x33]),
      },
    });
    const corruptRes = await injectRawRequest(app, {
      method: 'POST',
      path: '/api/document/analyze',
      headers: { 'content-type': corruptForm.contentType },
      bodyBuffer: corruptForm.bodyBuffer,
    });
    expect(corruptRes.status).toBe(400);
    expect(corruptRes.json().code).toBe('INVALID_FILE_TYPE');

    // 3. HTML, SVG, and spoofed WEBP/PNG bytes masquerading as image/jpeg
    const spoofedPayloads = [
      Buffer.from('<html><body><script>alert(1)</script></body></html>', 'utf8'),
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8'),
      Buffer.concat([Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'ascii'), Buffer.from('corrupt-webp')]),
      Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.from('not-valid-png-chunks'),
      ]),
    ];
    for (const buf of spoofedPayloads) {
      const f = buildMultipartForm({
        fields: { privacyCheckPassed: 'true' },
        file: {
          fieldName: 'croppedImage',
          filename: 'spoof.jpg',
          contentType: 'image/jpeg',
          buffer: buf,
        },
      });
      const r = await injectRawRequest(app, {
        method: 'POST',
        path: '/api/document/analyze',
        headers: { 'content-type': f.contentType },
        bodyBuffer: f.bodyBuffer,
      });
      expect(r.status).toBe(400);
      expect(r.json().code).toBe('INVALID_FILE_TYPE');
    }

    expect(createMock).not.toHaveBeenCalled();
  });

  it('analyzes image purely in memory (0 disk writes), strips EXIF, and returns completed analysis', async () => {
    const writeFileSpy = jest.spyOn(fs, 'writeFile');
    const writeFileSyncSpy = jest.spyOn(fs, 'writeFileSync');
    const promisesWriteSpy = jest.spyOn(fs.promises, 'writeFile');

    const createMock = jest.fn(async (body, opts) => {
      expect(opts?.signal).toBeInstanceOf(AbortSignal);
      const imagePart = body.messages[0].content[1];
      const base64Data = imagePart.image_url.url.replace('data:image/jpeg;base64,', '');
      const decoded = Buffer.from(base64Data, 'base64');
      const meta = await sharp(decoded).metadata();
      expect(meta.format).toBe('jpeg');
      expect(meta.exif).toBeUndefined();

      return {
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                statementDate: '2026-03-01',
                positions: [
                  {
                    name: 'Apple Inc',
                    symbol: 'AAPL',
                    isin: 'US0378331005',
                    exchange: 'US',
                    type: 'stock',
                    suggestedTags: ['equity'],
                    quantity: 10,
                    pricePerUnit: 195.5,
                    totalValue: 1955.0,
                    currency: 'USD',
                  },
                ],
                currency: 'USD',
              }),
            },
          },
        ],
      };
    });

    const app = createApp({
      documentAnalysisService: new DocumentAnalysisService({
        openAiClient: { chat: { completions: { create: createMock } } },
      }),
    });

    // Build JPEG with EXIF metadata to confirm stripping
    const jpegWithExif = await sharp({
      create: {
        width: 100,
        height: 80,
        channels: 3,
        background: { r: 200, g: 210, b: 220 },
      },
    })
      .jpeg()
      .withMetadata({ exif: { IFD0: { Make: 'SensitiveCamera' } } })
      .toBuffer();

    const form = buildMultipartForm({
      fields: {
        privacyCheckPassed: 'true',
        documentType: 'securities_depot',
      },
      file: {
        fieldName: 'croppedImage',
        filename: 'depot.jpg',
        contentType: 'image/jpeg',
        buffer: jpegWithExif,
      },
    });

    const tmpBefore = fs.readdirSync(os.tmpdir()).sort();

    const res = await injectRawRequest(app, {
      method: 'POST',
      path: '/api/document/analyze',
      headers: { 'content-type': form.contentType },
      bodyBuffer: form.bodyBuffer,
    });

    const tmpAfter = fs.readdirSync(os.tmpdir()).sort();
    expect(tmpAfter).toEqual(tmpBefore);

    expect(res.status).toBe(200);
    expect(res.json()).toMatchObject({
      success: true,
      status: 'completed',
      analysis: {
        statementDate: '2026-03-01',
        currency: 'USD',
        positions: [{ name: 'Apple Inc', symbol: 'AAPL', quantity: 10 }],
        eodhdMatches: [],
      },
    });
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(writeFileSpy).not.toHaveBeenCalled();
    expect(writeFileSyncSpy).not.toHaveBeenCalled();
    expect(promisesWriteSpy).not.toHaveBeenCalled();

    writeFileSpy.mockRestore();
    writeFileSyncSpy.mockRestore();
    promisesWriteSpy.mockRestore();
  });

  it('returns 504 ANALYSIS_TIMEOUT when OpenAI request times out or aborts via AbortSignal.timeout', async () => {
    const createMock = jest.fn(async (_body, opts?: { signal?: AbortSignal }) => {
      return new Promise<any>((_resolve, reject) => {
        if (opts?.signal?.aborted) {
          reject(opts.signal.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          return;
        }
        opts?.signal?.addEventListener(
          'abort',
          () => {
            reject(opts.signal?.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          },
          { once: true }
        );
      });
    });

    const app = createApp({
      documentAnalysisService: new DocumentAnalysisService({
        openAiClient: { chat: { completions: { create: createMock } } },
        timeoutMs: 40,
      }),
    });

    const pngBuf = await createSamplePng();
    const form = buildMultipartForm({
      fields: { privacyCheckPassed: 'true' },
      file: {
        fieldName: 'croppedImage',
        filename: 'doc.png',
        contentType: 'image/png',
        buffer: pngBuf,
      },
    });

    const tmpBefore = fs.readdirSync(os.tmpdir()).sort();

    const res = await injectRawRequest(app, {
      method: 'POST',
      path: '/api/document/analyze',
      headers: { 'content-type': form.contentType },
      bodyBuffer: form.bodyBuffer,
    });

    const tmpAfter = fs.readdirSync(os.tmpdir()).sort();
    expect(tmpAfter).toEqual(tmpBefore);

    expect(res.status).toBe(504);
    expect(res.json()).toMatchObject({
      code: 'ANALYSIS_TIMEOUT',
    });
  });

  it('fails closed on invalid Bearer token and applies distinct IP vs sub rate limits', async () => {
    const planJwtService = createTestPlanJwtService();
    const tokenUser1 = planJwtService.signPlanToken('user-1', {
      plan: 'nova',
      status: 'active',
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
    }).token;

    const createMock = jest.fn(async () => ({
      choices: [
        {
          finish_reason: 'stop',
          message: { content: '{"positions":[],"currency":"CHF"}' },
        },
      ],
    }));

    const app = createApp({
      planJwtService,
      documentAnalysisService: new DocumentAnalysisService({
        openAiClient: { chat: { completions: { create: createMock } } },
      }),
      documentRateLimitPerWindowAnonymous: 1,
      documentRateLimitPerWindowAuthenticated: 2,
    });

    const pngBuf = await createSamplePng();

    // Malformed / invalid Bearer token fails closed with 401
    const badAuthForm = buildMultipartForm({
      fields: { privacyCheckPassed: 'true' },
      file: {
        fieldName: 'croppedImage',
        filename: 'doc.png',
        contentType: 'image/png',
        buffer: pngBuf,
      },
    });
    const badAuthRes = await injectRawRequest(app, {
      method: 'POST',
      path: '/api/document/analyze',
      headers: {
        authorization: 'Bearer invalid.jwt.token',
        'content-type': badAuthForm.contentType,
      },
      bodyBuffer: badAuthForm.bodyBuffer,
    });
    expect(badAuthRes.status).toBe(401);
    expect(badAuthRes.json().code).toBe('INVALID_TOKEN');

    for (const badAuthHeader of ['Bearer ', 'Basic dXNlcjpwYXNz', '']) {
      const f = buildMultipartForm({
        fields: { privacyCheckPassed: 'true' },
        file: {
          fieldName: 'croppedImage',
          filename: 'doc.png',
          contentType: 'image/png',
          buffer: pngBuf,
        },
      });
      const r = await injectRawRequest(app, {
        method: 'POST',
        path: '/api/document/analyze',
        headers: {
          authorization: badAuthHeader,
          'content-type': f.contentType,
        },
        bodyBuffer: f.bodyBuffer,
      });
      expect(r.status).toBe(401);
      expect(r.json().code).toBe('INVALID_TOKEN');
    }

    // Anonymous limit = 1 per IP
    const anon1 = buildMultipartForm({
      fields: { privacyCheckPassed: 'true' },
      file: {
        fieldName: 'croppedImage',
        filename: 'doc.png',
        contentType: 'image/png',
        buffer: pngBuf,
      },
    });
    expect(
      (
        await injectRawRequest(app, {
          method: 'POST',
          path: '/api/document/analyze',
          headers: { 'content-type': anon1.contentType },
          bodyBuffer: anon1.bodyBuffer,
        })
      ).status
    ).toBe(200);

    const anon2 = buildMultipartForm({
      fields: { privacyCheckPassed: 'true' },
      file: {
        fieldName: 'croppedImage',
        filename: 'doc.png',
        contentType: 'image/png',
        buffer: pngBuf,
      },
    });
    const anon2Res = await injectRawRequest(app, {
      method: 'POST',
      path: '/api/document/analyze',
      headers: { 'content-type': anon2.contentType },
      bodyBuffer: anon2.bodyBuffer,
    });
    expect(anon2Res.status).toBe(429);
    expect(anon2Res.json().code).toBe('RATE_LIMIT_EXCEEDED');

    // Authenticated sub:user-1 has its own bucket of 2
    for (let i = 0; i < 2; i++) {
      const authForm = buildMultipartForm({
        fields: { privacyCheckPassed: 'true' },
        file: {
          fieldName: 'croppedImage',
          filename: 'doc.png',
          contentType: 'image/png',
          buffer: pngBuf,
        },
      });
      const r = await injectRawRequest(app, {
        method: 'POST',
        path: '/api/document/analyze',
        headers: {
          authorization: `Bearer ${tokenUser1}`,
          'content-type': authForm.contentType,
        },
        bodyBuffer: authForm.bodyBuffer,
      });
      expect(r.status).toBe(200);
    }

    const auth3 = buildMultipartForm({
      fields: { privacyCheckPassed: 'true' },
      file: {
        fieldName: 'croppedImage',
        filename: 'doc.png',
        contentType: 'image/png',
        buffer: pngBuf,
      },
    });
    const auth3Res = await injectRawRequest(app, {
      method: 'POST',
      path: '/api/document/analyze',
      headers: {
        authorization: `Bearer ${tokenUser1}`,
        'content-type': auth3.contentType,
      },
      bodyBuffer: auth3.bodyBuffer,
    });
    expect(auth3Res.status).toBe(429);
    expect(auth3Res.json().code).toBe('RATE_LIMIT_EXCEEDED');
  });

  it('enriches extracted positions via POST /api/document/enrich with EODHD candidates', async () => {
    const fetchMock = jest.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.includes('/search/NESN')) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              Code: 'NESN',
              Name: 'Nestle SA',
              Exchange: 'SW',
              Type: 'Common Stock',
              Currency: 'CHF',
              Country: 'Switzerland',
              ISIN: 'CH0038863350',
            },
            {
              Code: 'NESN',
              Name: 'Nestle SA',
              Exchange: 'DE',
              Type: 'Common Stock',
              Currency: 'EUR',
              Country: 'Germany',
              ISIN: 'CH0038863350',
            },
          ],
        } as unknown as Response;
      }
      if (target.includes('/real-time/NESN.SW')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ close: 89.4 }),
        } as unknown as Response;
      }
      if (target.includes('/real-time/NESN.DE')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ close: 92.1 }),
        } as unknown as Response;
      }
      return { ok: true, status: 200, json: async () => [] } as unknown as Response;
    });

    const eodhdService = new EODHDService({
      apiToken: 'test-eodhd-tok',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const app = createApp({
      eodhdService,
      documentAnalysisService: new DocumentAnalysisService({ eodhdService }),
    });

    const badRes = await injectRawRequest(app, {
      method: 'POST',
      path: '/api/document/enrich',
      headers: { 'content-type': 'application/json' },
      bodyBuffer: Buffer.from(JSON.stringify({ positions: 'invalid' }), 'utf8'),
    });
    expect(badRes.status).toBe(400);
    expect(badRes.json().code).toBe('INVALID_POSITIONS');

    const res = await injectRawRequest(app, {
      method: 'POST',
      path: '/api/document/enrich',
      headers: { 'content-type': 'application/json' },
      bodyBuffer: Buffer.from(
        JSON.stringify({
          positions: [{ name: 'Nestle', symbol: 'NESN', quantity: 5 }],
        }),
        'utf8'
      ),
    });

    expect(res.status).toBe(200);
    const data = res.json();
    expect(data.success).toBe(true);
    expect(data.positions).toHaveLength(1);
    expect(data.positions[0].hasMultipleCandidates).toBe(true);
    expect(data.positions[0].eodhdCandidates.length).toBeGreaterThan(1);
    expect(data.positions[0].eodhdMatch).toMatchObject({
      found: true,
      eodhdSymbol: 'NESN.DE',
      source: 'eodhd',
    });
  });

  it('enriches positions via ISIN lookup when symbol is missing and name has bank suffixes (e.g. TESLA ORD)', async () => {
    const fetchMock = jest.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.includes('/search/US88160R1014')) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              Code: 'TL0',
              Name: 'Tesla Inc',
              Exchange: 'XETRA',
              Type: 'Common Stock',
              Currency: 'EUR',
              Country: 'Germany',
              ISIN: 'US88160R1014',
            },
            {
              Code: 'TSLA',
              Name: 'Tesla Inc',
              Exchange: 'US',
              Type: 'Common Stock',
              Currency: 'USD',
              Country: 'USA',
              ISIN: 'US88160R1014',
            },
          ],
        } as unknown as Response;
      }
      if (target.includes('/real-time/TSLA.US')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ close: 412.5 }),
        } as unknown as Response;
      }
      if (target.includes('/real-time/TL0.XETRA')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ close: 389.1 }),
        } as unknown as Response;
      }
      return { ok: true, status: 200, json: async () => [] } as unknown as Response;
    });

    const eodhdService = new EODHDService({
      apiToken: 'test-eodhd-tok',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const app = createApp({
      eodhdService,
      documentAnalysisService: new DocumentAnalysisService({ eodhdService }),
    });

    const res = await injectRawRequest(app, {
      method: 'POST',
      path: '/api/document/enrich',
      headers: { 'content-type': 'application/json' },
      bodyBuffer: Buffer.from(
        JSON.stringify({
          positions: [
            {
              name: 'TESLA ORD',
              isin: 'US88160R1014',
              symbol: '',
              type: 'stock',
              currency: 'USD',
              quantity: 10,
            },
          ],
        }),
        'utf8'
      ),
    });

    expect(res.status).toBe(200);
    const data = res.json();
    expect(data.positions[0].hasMultipleCandidates).toBe(true);
    expect(data.positions[0].eodhdMatch).toMatchObject({
      found: true,
      eodhdSymbol: 'TSLA.US',
      isin: 'US88160R1014',
      currentPrice: 412.5,
      currency: 'USD',
      source: 'eodhd',
    });
  });

  it('strips bank statement suffixes on name fallback and handles exchange-qualified symbols like NESN.SW', async () => {
    const fetchMock = jest.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.includes('/search/TESLA%20ORD')) {
        return { ok: true, status: 200, json: async () => [] } as unknown as Response;
      }
      if (target.includes('/search/TESLA')) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              Code: 'TSLA',
              Name: 'Tesla Inc',
              Exchange: 'US',
              Type: 'Common Stock',
              Currency: 'USD',
              Country: 'USA',
              ISIN: 'US88160R1014',
            },
          ],
        } as unknown as Response;
      }
      if (target.includes('/search/NESN')) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              Code: 'NESN',
              Name: 'Nestle SA',
              Exchange: 'DE',
              Type: 'Common Stock',
              Currency: 'EUR',
              Country: 'Germany',
              ISIN: 'CH0038863350',
            },
            {
              Code: 'NESN',
              Name: 'Nestle SA',
              Exchange: 'SW',
              Type: 'Common Stock',
              Currency: 'CHF',
              Country: 'Switzerland',
              ISIN: 'CH0038863350',
            },
          ],
        } as unknown as Response;
      }
      if (target.includes('/real-time/TSLA.US')) {
        return { ok: true, status: 200, json: async () => ({ close: 410 }) } as unknown as Response;
      }
      if (target.includes('/real-time/NESN.SW')) {
        return { ok: true, status: 200, json: async () => ({ close: 89.4 }) } as unknown as Response;
      }
      if (target.includes('/real-time/NESN.DE')) {
        return { ok: true, status: 200, json: async () => ({ close: 92.1 }) } as unknown as Response;
      }
      return { ok: true, status: 200, json: async () => [] } as unknown as Response;
    });

    const eodhdService = new EODHDService({
      apiToken: 'test-eodhd-tok',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const app = createApp({
      eodhdService,
      documentAnalysisService: new DocumentAnalysisService({ eodhdService }),
    });

    const res = await injectRawRequest(app, {
      method: 'POST',
      path: '/api/document/enrich',
      headers: { 'content-type': 'application/json' },
      bodyBuffer: Buffer.from(
        JSON.stringify({
          positions: [
            { name: 'TESLA ORD', quantity: 2 },
            { name: 'NESTLE SA NAMEN', symbol: 'NESN.SW', currency: 'CHF', quantity: 5 },
          ],
        }),
        'utf8'
      ),
    });

    expect(res.status).toBe(200);
    const data = res.json();
    expect(data.positions[0].eodhdMatch).toMatchObject({
      found: true,
      eodhdSymbol: 'TSLA.US',
      source: 'eodhd',
    });
    expect(data.positions[1].eodhdMatch).toMatchObject({
      found: true,
      eodhdSymbol: 'NESN.SW',
      currency: 'CHF',
      source: 'eodhd',
    });
  });
});
