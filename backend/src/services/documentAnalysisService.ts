import OpenAI from 'openai';
import sharp from 'sharp';
import { EODHDService, getEodhdService } from './eodhdService';
import { isTimeoutError } from '../utils/marketErrors';

export type DocumentType =
  | 'securities_depot'
  | 'invoice'
  | 'bitcoin_wallet'
  | 'pension_statement';

export const ALLOWED_DOCUMENT_TYPES = new Set<DocumentType>([
  'securities_depot',
  'invoice',
  'bitcoin_wallet',
  'pension_statement',
]);

export interface DocumentPosition {
  name?: string;
  isin?: string | null;
  symbol?: string | null;
  exchange?: string | null;
  type?: string;
  suggestedTags?: string[];
  quantity?: number;
  pricePerUnit?: number | null;
  totalValue?: number | null;
  currency?: string;
  [key: string]: unknown;
}

export interface EodhdCandidate {
  found: true;
  eodhdSymbol: string;
  exchange: string;
  category: string;
  name: string | null;
  currentPrice: number | null;
  currency: string;
  country: string | null;
  isin: string | null;
  source: 'eodhd';
  hasPrice?: boolean;
  priority?: number;
  score?: number;
}

export interface EodhdNotFound {
  found: false;
  source: 'manual';
}

export type EodhdMatchResult = EodhdCandidate | EodhdNotFound;

export interface EnrichedPosition extends DocumentPosition {
  eodhdMatch: EodhdMatchResult;
  eodhdCandidates?: EodhdCandidate[];
  hasMultipleCandidates?: boolean;
}

export interface InvoiceItem {
  description: string;
  amount: number;
  category?: string;
}

export interface DocumentAnalysisResult {
  statementDate: string | null;
  positions: DocumentPosition[];
  invoiceDate: string | null;
  vendorName: string | null;
  invoiceAmount: number | null;
  currency: string;
  invoiceItems: InvoiceItem[] | null;
  eodhdMatches: unknown[];
  error?: string;
}

export interface OpenAICompletionClient {
  chat: {
    completions: {
      create: (
        body: {
          model: string;
          messages: any[];
          max_tokens?: number;
          temperature?: number;
        },
        options?: { signal?: AbortSignal }
      ) => Promise<{
        choices: Array<{
          finish_reason?: string | null;
          message: {
            content?: string | null;
            refusal?: string | null;
          };
        }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
        };
      }>;
    };
  };
}

export class DocumentAnalysisError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(message: string, statusCode: number, code: string) {
    super(message);
    this.name = 'DocumentAnalysisError';
    this.statusCode = statusCode;
    this.code = code;
    Object.setPrototypeOf(this, DocumentAnalysisError.prototype);
  }
}

export interface DocumentAnalysisServiceOptions {
  openAiClient?: OpenAICompletionClient;
  openAiApiKey?: string;
  eodhdService?: EODHDService;
  timeoutMs?: number;
}

export function detectImageSignature(
  buffer: Buffer
): 'jpeg' | 'png' | 'webp' | null {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    // Allow minimal 3+ byte JPEG or 8+ byte PNG checks
    if (
      Buffer.isBuffer(buffer) &&
      buffer.length >= 3 &&
      buffer[0] === 0xff &&
      buffer[1] === 0xd8 &&
      buffer[2] === 0xff
    ) {
      return 'jpeg';
    }
    if (
      Buffer.isBuffer(buffer) &&
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    ) {
      return 'png';
    }
    return null;
  }

  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpeg';
  }

  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'png';
  }

  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }

  return null;
}

export class DocumentAnalysisService {
  private openAiClient: OpenAICompletionClient | null;
  private cachedApiKey: string | null = null;
  private readonly openAiApiKey?: string;
  private readonly eodhdService: EODHDService;
  public readonly timeoutMs: number;

  constructor(options: DocumentAnalysisServiceOptions = {}) {
    this.openAiClient = options.openAiClient ?? null;
    if (options.openAiApiKey !== undefined) {
      this.openAiApiKey = options.openAiApiKey;
    }
    this.eodhdService = options.eodhdService || getEodhdService();
    const envTimeout = Number(process.env.OPENAI_TIMEOUT_MS);
    this.timeoutMs =
      options.timeoutMs ??
      (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : 10_000);
  }

  private getOpenAIClient(): OpenAICompletionClient {
    if (this.openAiClient) {
      return this.openAiClient;
    }
    const apiKey = this.openAiApiKey ?? process.env.OPENAI_API_KEY;
    if (!apiKey) {
      throw new DocumentAnalysisError(
        'OpenAI service is not configured',
        503,
        'OPENAI_UNAVAILABLE'
      );
    }
    if (!this.openAiClient || this.cachedApiKey !== apiKey) {
      this.openAiClient = new OpenAI({ apiKey }) as unknown as OpenAICompletionClient;
      this.cachedApiKey = apiKey;
    }
    return this.openAiClient;
  }

  /**
   * Validate magic bytes + decode & re-encode raster image in memory via sharp.
   * Strips EXIF metadata and rejects spoofed or malformed buffers with 400 INVALID_FILE_TYPE.
   */
  async validateAndSanitizeImage(buffer: Buffer): Promise<string> {
    const sig = detectImageSignature(buffer);
    if (!sig) {
      throw new DocumentAnalysisError(
        'Invalid or unsupported image file signature. Allowed: JPEG, PNG, WEBP.',
        400,
        'INVALID_FILE_TYPE'
      );
    }

    try {
      const metadata = await sharp(buffer).metadata();
      if (
        !metadata.format ||
        !['jpeg', 'png', 'webp'].includes(metadata.format) ||
        !metadata.width ||
        !metadata.height
      ) {
        throw new DocumentAnalysisError(
          'Invalid or unsupported image file signature. Allowed: JPEG, PNG, WEBP.',
          400,
          'INVALID_FILE_TYPE'
        );
      }

      // Re-encode in memory (rotate for orientation, resize max 1200px width, JPEG q92; strips EXIF)
      const sanitized = await sharp(buffer)
        .rotate()
        .resize({ width: 1200, withoutEnlargement: true })
        .jpeg({ quality: 92 })
        .toBuffer();

      return sanitized.toString('base64');
    } catch (err: unknown) {
      if (err instanceof DocumentAnalysisError) {
        throw err;
      }
      throw new DocumentAnalysisError(
        'Invalid or unsupported image file signature. Allowed: JPEG, PNG, WEBP.',
        400,
        'INVALID_FILE_TYPE'
      );
    }
  }

  private getPromptConfig(documentType: DocumentType): {
    prompt: string;
    maxTokens: number;
  } {
    switch (documentType) {
      case 'securities_depot':
      case 'pension_statement':
        return {
          maxTokens: 6000,
          prompt: `Analysiere diesen Wertpapier-Depot-Auszug und extrahiere folgende Informationen im JSON-Format:

{
  "statementDate": "YYYY-MM-DD",
  "positions": [
    {
      "name": "Wertpapier-Name",
      "isin": "ISIN-Nummer (falls vorhanden)",
      "symbol": "Ticker-Symbol (falls vorhanden)",
      "exchange": "Börse/Exchange (z.B. SW, US, DE, XETRA - falls im Dokument vorhanden)",
      "type": "Typ: 'stock', 'etf', 'bond', 'fund', 'crypto' - falls erkennbar",
      "suggestedTags": ["tag1", "tag2"],
      "quantity": 100,
      "pricePerUnit": 123.45,
      "totalValue": 12345.00,
      "currency": "CHF"
    }
  ],
  "currency": "CHF"
}

Wichtig:
- Extrahiere alle Positionen mit ISIN oder Symbol
- Falls eine Börse/Exchange genannt wird (z.B. "Swiss Exchange", "XETRA", "NYSE"), extrahiere diese als Kürzel (SW, DE, US)
- Wenn das Symbol bereits die Börse enthält (z.B. "ZURN.SW"), extrahiere "SW" als exchange
- Für den Typ verwende nur: 'stock', 'etf', 'bond', 'fund', 'crypto'

Tag-Erkennung (suggestedTags):
Analysiere den Namen und ordne passende Tags zu:

Für ETFs und Fonds:
- "equity" wenn Aktien-ETF/Fonds (z.B. "MSCI World", "S&P 500", "Equity Fund")
- "bond" wenn Anleihen-ETF/Fonds (z.B. "Government Bond", "Corporate Bond")
- "real_estate" wenn Immobilien-ETF/Fonds (z.B. "Real Estate", "REIT", "Property Fund")
- "edelmetalle" wenn Edelmetall-ETF (z.B. "Gold", "Silver", "Precious Metals")
- "bitcoin" wenn Bitcoin-ETF (z.B. "Bitcoin", "BTC")
- "altcoin" wenn andere Krypto-ETFs (z.B. "Ethereum", "Crypto", aber nicht Bitcoin)
- "other" wenn keine der obigen Kategorien passt
- "growth" wenn Wachstumsfonds (z.B. "Growth Fund", "Wachstum")
- "balanced" wenn ausgewogen (z.B. "Balanced", "Mix", "60/40")
- "value" wenn Value-Fokus (z.B. "Value Fund", "Dividend")
- "income" wenn Einkommensfokus (z.B. "Income", "Dividend", "Ertrag")

Für Krypto-Produkte:
- "bitcoin" wenn Bitcoin
- "altcoin" wenn andere Kryptowährungen

Wähle NUR EIN Tag pro Position (das am besten passende).
Falls kein Tag eindeutig passt, lasse suggestedTags leer: []

- Stelle sicher, dass quantity numerisch ist
- pricePerUnit und totalValue als Dezimalzahlen
- Falls Datum nicht klar ist, verwende null
- Ignoriere Header/Footer und persönliche Daten
- Falls das Dokument nicht lesbar ist oder keine Positionen enthält, gib trotzdem ein gültiges JSON zurück mit leerem positions Array
- Antworte IMMER mit gültigem JSON, niemals mit normalem Text`,
        };

      case 'invoice':
        return {
          maxTokens: 2000,
          prompt: `Analysiere diese Rechnung und extrahiere folgende Informationen im JSON-Format:

{
  "invoiceDate": "YYYY-MM-DD",
  "vendorName": "Firmenname",
  "invoiceAmount": 123.45,
  "currency": "CHF",
  "invoiceItems": [
    {
      "description": "Beschreibung",
      "amount": 100.00,
      "category": "Krankenkasse|Steuern|Versicherung|Utilities|Sonstiges"
    }
  ]
}

Wichtig:
- Extrahiere Rechnungsdatum, Firma, Gesamtbetrag
- Versuche Einzelposten zu erkennen
- Ordne jedem Posten eine Kategorie zu
- Währung meistens CHF in der Schweiz
- Falls Informationen fehlen, verwende null`,
        };

      case 'bitcoin_wallet':
        return {
          maxTokens: 3000,
          prompt: `Analysiere diesen Bitcoin/Crypto Wallet Screenshot und extrahiere folgende Informationen im JSON-Format:

{
  "statementDate": "YYYY-MM-DD",
  "positions": [
    {
      "name": "Bitcoin",
      "symbol": "BTC",
      "quantity": 0.12345678,
      "pricePerUnit": 45000.00,
      "totalValue": 5556.00,
      "currency": "USD"
    }
  ],
  "currency": "USD"
}

Wichtig:
- Extrahiere alle Crypto-Positionen (BTC, ETH, etc.)
- quantity mit voller Präzision (8 Dezimalstellen für BTC)
- pricePerUnit falls angezeigt
- Währung oft USD oder CHF`,
        };
    }
  }

  private extractJsonString(content: string): string {
    const fencedJson = content.match(/```json\s*\n([\s\S]*)\n\s*```/);
    if (fencedJson?.[1]) {
      return fencedJson[1].trim();
    }
    const fenced = content.match(/```\s*\n([\s\S]*)\n\s*```/);
    if (fenced?.[1]) {
      return fenced[1].trim();
    }
    return content.trim();
  }

  private emptyAnalysis(errorMessage?: string): DocumentAnalysisResult {
    return {
      statementDate: null,
      positions: [],
      invoiceDate: null,
      vendorName: null,
      invoiceAmount: null,
      currency: 'CHF',
      invoiceItems: null,
      eodhdMatches: [],
      ...(errorMessage ? { error: errorMessage } : {}),
    };
  }

  async analyzeDocumentBuffer(
    imageBuffer: Buffer,
    documentType: DocumentType = 'securities_depot'
  ): Promise<DocumentAnalysisResult> {
    if (!ALLOWED_DOCUMENT_TYPES.has(documentType)) {
      throw new DocumentAnalysisError(
        'Unsupported documentType',
        400,
        'INVALID_DOCUMENT_TYPE'
      );
    }

    const base64Image = await this.validateAndSanitizeImage(imageBuffer);
    const { prompt, maxTokens } = this.getPromptConfig(documentType);
    const client = this.getOpenAIClient();

    let response: Awaited<ReturnType<OpenAICompletionClient['chat']['completions']['create']>>;
    try {
      response = await client.chat.completions.create(
        {
          model: 'gpt-4o',
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: prompt },
                {
                  type: 'image_url',
                  image_url: {
                    url: `data:image/jpeg;base64,${base64Image}`,
                  },
                },
              ],
            },
          ],
          max_tokens: maxTokens,
          temperature: 0.3,
        },
        { signal: AbortSignal.timeout(this.timeoutMs) }
      );
    } catch (error: unknown) {
      if (error instanceof DocumentAnalysisError) {
        throw error;
      }
      if (isTimeoutError(error) || (error as { name?: string })?.name === 'APIConnectionTimeoutError') {
        throw new DocumentAnalysisError(
          'Document analysis timed out',
          504,
          'ANALYSIS_TIMEOUT'
        );
      }
      const message = error instanceof Error ? error.message : 'OpenAI request failed';
      throw new DocumentAnalysisError(
        `Document analysis upstream unavailable: ${message}`,
        503,
        'OPENAI_UNAVAILABLE'
      );
    }

    const choice = response.choices?.[0];
    if (!choice) {
      return this.emptyAnalysis('ChatGPT hat keine Antwort zurückgegeben. Bitte versuchen Sie es erneut.');
    }

    if (choice.finish_reason === 'length') {
      return this.emptyAnalysis(
        'Das Dokument enthält zu viele Positionen. Bitte teilen Sie es in mehrere kleinere Dokumente auf (z.B. maximal 40 Positionen pro Dokument).'
      );
    }

    if (choice.message?.refusal) {
      return this.emptyAnalysis(
        'Bild konnte nicht verarbeitet werden. Bitte stellen Sie sicher, dass persönliche Daten unkenntlich gemacht sind.'
      );
    }

    const content = choice.message?.content;
    if (!content) {
      return this.emptyAnalysis('ChatGPT hat keine Antwort zurückgegeben. Bitte versuchen Sie es erneut.');
    }

    if (
      content.includes('tut mir leid') ||
      content.includes('kann nicht') ||
      content.includes('unable to')
    ) {
      return this.emptyAnalysis(
        'Dokument konnte nicht analysiert werden. Bitte versuchen Sie ein klareres Bild.'
      );
    }

    const jsonString = this.extractJsonString(content);
    let parsed: any;
    try {
      parsed = JSON.parse(jsonString);
    } catch {
      return this.emptyAnalysis(
        'Dokument konnte nicht analysiert werden. Bitte versuchen Sie ein klareres Bild.'
      );
    }

    return {
      statementDate: parsed?.statementDate ?? null,
      positions: Array.isArray(parsed?.positions) ? parsed.positions : [],
      invoiceDate: parsed?.invoiceDate ?? null,
      vendorName: parsed?.vendorName ?? null,
      invoiceAmount:
        typeof parsed?.invoiceAmount === 'number' && Number.isFinite(parsed.invoiceAmount)
          ? parsed.invoiceAmount
          : null,
      currency: typeof parsed?.currency === 'string' && parsed.currency ? parsed.currency : 'CHF',
      invoiceItems: Array.isArray(parsed?.invoiceItems) ? parsed.invoiceItems : null,
      eodhdMatches: Array.isArray(parsed?.eodhdMatches) ? parsed.eodhdMatches : [],
    };
  }

  private mapCategory(type?: string | null): string {
    if (!type) return 'stock';
    const lower = type.toLowerCase();
    if (lower.includes('etf')) return 'etf';
    if (lower.includes('bond') || lower.includes('debt')) return 'bond';
    if (lower.includes('crypto') || lower.includes('currency')) return 'crypto';
    return 'stock';
  }

  private extractRoundedPrice(priceDetails: any): number | null {
    if (!priceDetails || typeof priceDetails !== 'object') return null;
    for (const field of [priceDetails.close, priceDetails.previousClose, priceDetails.last]) {
      if (field !== null && field !== undefined && field !== 'NA') {
        const parsed = Number.parseFloat(String(field));
        if (Number.isFinite(parsed)) {
          return Math.round(parsed * 100) / 100;
        }
      }
    }
    return null;
  }

  async lookupEODHD(
    _isin?: string | null,
    symbol?: string | null,
    name?: string | null
  ): Promise<
    | EodhdCandidate
    | EodhdNotFound
    | {
        found: true;
        multipleCandidates: true;
        candidates: EodhdCandidate[];
        bestMatch: EodhdCandidate;
      }
  > {
    if (!symbol && !name) {
      return { found: false, source: 'manual' };
    }

    try {
      if (symbol) {
        const searchVariants = [
          symbol,
          `${symbol}-USD`,
          `${symbol}.USD`,
          `${symbol}-EUR`,
          `${symbol}.CC`,
          `${symbol}.US`,
          `${symbol}.L`,
          `${symbol}.DE`,
          `${symbol}.SW`,
        ];

        const allMatches: any[] = [];
        for (const variant of searchVariants) {
          try {
            const searchResults = await this.eodhdService.searchSymbols(variant);
            if (Array.isArray(searchResults) && searchResults.length > 0) {
              const symbolUpper = symbol.toUpperCase();
              const relevant = searchResults.filter((r) => {
                const resultSymbol = String(r.symbol || '').toUpperCase();
                return (
                  resultSymbol === symbolUpper ||
                  resultSymbol.startsWith(`${symbolUpper}-`) ||
                  resultSymbol.startsWith(`${symbolUpper}.`)
                );
              });
              if (relevant.length > 0) {
                allMatches.push(...relevant);
              }
            }
          } catch {
            // Continue checking remaining variants
          }
        }

        if (allMatches.length > 0) {
          const seen = new Set<string>();
          const uniqueMatches = allMatches.filter((m) => {
            const key = `${m.symbol}.${m.exchange}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          });

          const exchangePriority = ['US', 'LSE', 'L', 'DE', 'XETRA', 'SW', 'PA', 'TO'];
          const candidateResults = await Promise.all(
            uniqueMatches.map(async (match): Promise<EodhdCandidate | null> => {
              const fullSymbol = `${match.symbol}.${match.exchange}`;
              try {
                const priceDetails = await this.eodhdService.getRealTimePrice(fullSymbol);
                const currentPrice = this.extractRoundedPrice(priceDetails);
                const hasPrice = Boolean(currentPrice && currentPrice > 0);
                const idx = exchangePriority.indexOf(match.exchange);
                const priority = idx !== -1 ? idx : 999;

                return {
                  found: true,
                  eodhdSymbol: fullSymbol,
                  exchange: match.exchange,
                  category: this.mapCategory(match.type),
                  name: match.name || null,
                  currentPrice: hasPrice ? currentPrice : null,
                  currency: match.currency || 'USD',
                  country: match.country || null,
                  isin: match.isin || null,
                  source: 'eodhd',
                  hasPrice,
                  priority,
                  score: hasPrice ? priority : priority + 1000,
                };
              } catch {
                return null;
              }
            })
          );

          const candidates = candidateResults.filter(
            (c): c is EodhdCandidate => c !== null
          );
          candidates.sort((a, b) => (a.score ?? 9999) - (b.score ?? 9999));

          if (candidates.length > 1 && candidates[0]) {
            return {
              found: true,
              multipleCandidates: true,
              candidates,
              bestMatch: candidates[0],
            };
          }
          if (candidates.length === 1 && candidates[0]) {
            return candidates[0];
          }
        }

        try {
          const result = await this.eodhdService.findBestSymbol(symbol);
          if (result) {
            const details = await this.eodhdService.getRealTimePrice(result);
            if (details && details.code !== 'error') {
              let category = 'stock';
              let currency = 'USD';
              let fullName: string | null = null;
              let exchange = result.split('.')[1] || 'US';
              let country: string | null = null;
              let isin: string | null = null;

              try {
                const searchSymbol = result.split('.')[0] || result;
                const searchResults = await this.eodhdService.searchSymbols(searchSymbol);
                const exactMatch = searchResults.find(
                  (r) => `${r.symbol}.${r.exchange}` === result || r.symbol === searchSymbol
                );
                if (exactMatch) {
                  category = this.mapCategory(exactMatch.type);
                  if (exactMatch.currency) currency = exactMatch.currency;
                  if (exactMatch.name) fullName = exactMatch.name;
                  if (exactMatch.exchange) exchange = exactMatch.exchange;
                  if (exactMatch.country) country = exactMatch.country;
                  if (exactMatch.isin) isin = exactMatch.isin;
                }
              } catch {
                // Keep defaults
              }

              return {
                found: true,
                eodhdSymbol: result,
                exchange,
                category,
                name: fullName || details.Name || null,
                currentPrice: this.extractRoundedPrice(details),
                currency,
                country,
                isin,
                source: 'eodhd',
              };
            }
          }
        } catch {
          // Fall through to name search
        }
      }

      if (name) {
        const searchResults = await this.eodhdService.searchSymbols(name);
        if (searchResults && searchResults.length > 0 && searchResults[0]) {
          const match = searchResults[0];
          const fullSymbol = `${match.symbol}.${match.exchange}`;
          let currentPrice: number | null = null;
          try {
            const priceDetails = await this.eodhdService.getRealTimePrice(fullSymbol);
            currentPrice = this.extractRoundedPrice(priceDetails);
          } catch {
            // Optional price
          }

          return {
            found: true,
            eodhdSymbol: fullSymbol,
            exchange: match.exchange,
            category: this.mapCategory(match.type),
            name: match.name || null,
            currentPrice,
            currency: match.currency || 'USD',
            country: match.country || null,
            isin: match.isin || null,
            source: 'eodhd',
          };
        }
      }

      return { found: false, source: 'manual' };
    } catch {
      return { found: false, source: 'manual' };
    }
  }

  async enrichPositionsWithEODHD(
    positions: DocumentPosition[]
  ): Promise<EnrichedPosition[]> {
    if (!positions || positions.length === 0) {
      return [];
    }

    return Promise.all(
      positions.map(async (position): Promise<EnrichedPosition> => {
        const searchName = position.name || position.symbol || null;
        const matchResult = await this.lookupEODHD(
          position.isin ?? null,
          position.symbol ?? null,
          searchName
        );

        if (
          'multipleCandidates' in matchResult &&
          matchResult.multipleCandidates
        ) {
          return {
            ...position,
            eodhdMatch: matchResult.bestMatch,
            eodhdCandidates: matchResult.candidates,
            hasMultipleCandidates: true,
          };
        }

        return {
          ...position,
          eodhdMatch: matchResult as EodhdMatchResult,
        };
      })
    );
  }
}

let defaultDocumentAnalysisService: DocumentAnalysisService | null = null;

export function getDocumentAnalysisService(): DocumentAnalysisService {
  if (!defaultDocumentAnalysisService) {
    defaultDocumentAnalysisService = new DocumentAnalysisService();
  }
  return defaultDocumentAnalysisService;
}
