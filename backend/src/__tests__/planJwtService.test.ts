import crypto from 'crypto';
import { PlanJwtService, resolveEffectivePlan } from '../services/planJwtService';

function base64UrlToUint8Array(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(input.length / 4) * 4, '=');
  return new Uint8Array(Buffer.from(padded, 'base64'));
}

function spkiPemToArrayBuffer(pem: string): ArrayBuffer {
  const base64 = pem
    .replace(/-----BEGIN PUBLIC KEY-----/g, '')
    .replace(/-----END PUBLIC KEY-----/g, '')
    .replace(/\s+/g, '');
  const buf = Buffer.from(base64, 'base64');
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

describe('PlanJwtService (ES256)', () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const privateKeyPem = privateKey.export({ type: 'sec1', format: 'pem' }).toString();
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

  const service = new PlanJwtService({
    privateKeyPem,
    kid: 'stararc-2026-v1',
  });

  it('derives the matching SPKI public key from the private key', () => {
    expect(service.getPublicKeyPem().trim()).toBe(publicKeyPem.trim());
  });

  it('signs a 30-day ES256 plan JWT verifiable with WebCrypto ECDSA P-256', async () => {
    const now = Math.floor(Date.now() / 1000);
    const periodEnd = now + 365 * 24 * 60 * 60;

    const { token, payload } = service.signPlanToken(
      '550e8400-e29b-41d4-a716-446655440000',
      {
        plan: 'nova',
        status: 'active',
        currentPeriodEnd: periodEnd,
      },
      now
    );

    const parts = token.split('.');
    expect(parts).toHaveLength(3);

    const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8'));
    expect(header).toEqual({
      alg: 'ES256',
      typ: 'JWT',
      kid: 'stararc-2026-v1',
    });

    expect(payload).toEqual({
      iss: 'stararc',
      aud: 'spaceship',
      sub: '550e8400-e29b-41d4-a716-446655440000',
      plan: 'nova',
      status: 'active',
      currentPeriodEnd: periodEnd,
      entitlements: ['byo_sync', 'encrypted_backup', 'mortgages', 'document_scanner'],
      iat: now,
      exp: now + 30 * 24 * 60 * 60,
    });

    // Verify with server-side verifier
    const verified = service.verifyPlanToken(token);
    expect(verified.plan).toBe('nova');
    expect(verified.sub).toBe('550e8400-e29b-41d4-a716-446655440000');

    // Verify with WebCrypto (exact same mechanism Spaceship browser uses)
    const subtle = crypto.webcrypto.subtle;
    const importedKey = await subtle.importKey(
      'spki',
      spkiPemToArrayBuffer(publicKeyPem),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );

    const signingInput = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const signatureBytes = base64UrlToUint8Array(parts[2]!);

    const isValid = await subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      importedKey,
      signatureBytes,
      signingInput
    );
    expect(isValid).toBe(true);

    // Tampering with the payload must fail verification
    const tamperedPayload = Buffer.from(
      JSON.stringify({ ...payload, plan: 'galaxy' })
    ).toString('base64url');
    const tamperedToken = `${parts[0]}.${tamperedPayload}.${parts[2]}`;
    expect(() => service.verifyPlanToken(tamperedToken)).toThrow();
  });

  it('resolves effective plan correctly across subscription statuses', () => {
    const now = 1_770_000_000;
    expect(resolveEffectivePlan({ plan: 'nova', status: 'active', currentPeriodEnd: now + 1000 }, now)).toBe('nova');
    expect(resolveEffectivePlan({ plan: 'galaxy', status: 'trialing', currentPeriodEnd: now + 1000 }, now)).toBe('galaxy');
    expect(resolveEffectivePlan({ plan: 'nova', status: 'past_due', currentPeriodEnd: now - 3 * 86400 }, now)).toBe('nova');
    expect(resolveEffectivePlan({ plan: 'nova', status: 'past_due', currentPeriodEnd: now - 10 * 86400 }, now)).toBe('free');
    expect(resolveEffectivePlan({ plan: 'galaxy', status: 'canceled', currentPeriodEnd: now + 1000 }, now)).toBe('free');
    expect(resolveEffectivePlan({ plan: 'nova', status: 'inactive', currentPeriodEnd: null }, now)).toBe('free');
  });
});
