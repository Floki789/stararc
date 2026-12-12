import crypto from 'crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_PERIOD_SECONDS = 30;
const TOTP_DIGITS = 6;
const ENVELOPE_PREFIX = 'v1';

export function encodeBase32(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';

  for (let i = 0; i < buffer.length; i++) {
    value = (value << 8) | (buffer[i] ?? 0);
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET.charAt((value >>> (bits - 5)) & 31);
      bits -= 5;
    }
  }

  if (bits > 0) {
    output += BASE32_ALPHABET.charAt((value << (5 - bits)) & 31);
  }
  return output;
}

export function decodeBase32(base32: string): Buffer {
  const cleaned = base32.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (let i = 0; i < cleaned.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(cleaned.charAt(i));
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  return Buffer.from(bytes);
}

/**
 * Generate a 160-bit (20-byte) cryptographically random Base32 TOTP secret (32 Base32 characters).
 */
export function generateTotpSecret(): string {
  return encodeBase32(crypto.randomBytes(20));
}

export function buildTotpOtpauthUri(
  accountName: string,
  base32Secret: string,
  issuer: string = 'StarArc'
): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(accountName)}`;
  const params = new URLSearchParams({
    secret: base32Secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

export function getCurrentTotpStep(nowMs: number = Date.now()): number {
  return Math.floor(nowMs / 1000 / TOTP_PERIOD_SECONDS);
}

/**
 * Compute RFC 6238 / RFC 4226 6-digit TOTP code for a given 30-second time step.
 */
export function computeTotpCodeForStep(base32Secret: string, step: number): string {
  const key = decodeBase32(base32Secret);
  const counter = Buffer.alloc(8);
  const high = Math.floor(step / 0x100000000);
  const low = step >>> 0;
  counter.writeUInt32BE(high, 0);
  counter.writeUInt32BE(low, 4);

  const hmac = crypto.createHmac('sha1', key).update(counter).digest();
  const offset = (hmac[hmac.length - 1] ?? 0) & 0x0f;
  const binary =
    (((hmac[offset] ?? 0) & 0x7f) << 24) |
    (((hmac[offset + 1] ?? 0) & 0xff) << 16) |
    (((hmac[offset + 2] ?? 0) & 0xff) << 8) |
    ((hmac[offset + 3] ?? 0) & 0xff);

  const otp = binary % 10 ** TOTP_DIGITS;
  return otp.toString().padStart(TOTP_DIGITS, '0');
}

export interface TotpVerificationResult {
  valid: boolean;
  matchedStep: number | null;
}

/**
 * Verify a 6-digit TOTP code across `[-window, +window]` 30-second steps using constant-time comparison
 * and enforce `matchedStep > lastUsedStep` to prevent same-window replay attacks.
 */
export function verifyTotpCode(
  base32Secret: string,
  rawCode: string,
  lastUsedStep: number = 0,
  nowMs: number = Date.now(),
  window: number = 1
): TotpVerificationResult {
  const code = rawCode.replace(/\s+/g, '').trim();
  if (!/^\d{6}$/.test(code)) {
    return { valid: false, matchedStep: null };
  }

  const providedBuf = Buffer.from(code, 'utf8');
  const baseStep = getCurrentTotpStep(nowMs);

  for (let delta = -window; delta <= window; delta++) {
    const step = baseStep + delta;
    if (step <= lastUsedStep) {
      continue;
    }
    const expected = computeTotpCodeForStep(base32Secret, step);
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (
      expectedBuf.length === providedBuf.length &&
      crypto.timingSafeEqual(expectedBuf, providedBuf)
    ) {
      return { valid: true, matchedStep: step };
    }
  }

  return { valid: false, matchedStep: null };
}

export function deriveTotpEncryptionKey(secretMaterial: string): Buffer {
  return crypto
    .createHmac('sha256', secretMaterial)
    .update('stararc:totp:secret:aes256gcm:v1', 'utf8')
    .digest();
}

export function encryptTotpSecret(base32Secret: string, keyMaterial: string): string {
  const key = deriveTotpEncryptionKey(keyMaterial);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(base32Secret, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${ENVELOPE_PREFIX}:${iv.toString('hex')}:${authTag.toString('hex')}:${ciphertext.toString('hex')}`;
}

export function decryptTotpSecret(encryptedEnvelope: string, keyMaterial: string): string {
  const parts = encryptedEnvelope.split(':');
  const [prefix, ivHex, tagHex, ciphertextHex] = parts;
  if (parts.length !== 4 || prefix !== ENVELOPE_PREFIX || !ivHex || !tagHex || !ciphertextHex) {
    throw new Error('Unsupported encrypted TOTP secret envelope');
  }
  const key = deriveTotpEncryptionKey(keyMaterial);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(ciphertextHex, 'hex')),
    decipher.final(),
  ]);
  return plaintext.toString('utf8');
}
