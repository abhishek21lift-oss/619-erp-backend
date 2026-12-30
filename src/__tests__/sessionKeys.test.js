'use strict';
// Session tokens: legacy HS256 stays the fallback until an RSA key pair is
// configured, then signing is RS256 and HS256 verification is refused.

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { signingKey, verifySessionToken, keyProblem } = require('../lib/sessionKeys');
const { signAccessToken } = require('../lib/authSession');

const KEYS = ['JWT_SECRET', 'JWT_PRIVATE_KEY', 'JWT_PUBLIC_KEY'];
const ORIGINAL = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  for (const k of KEYS) {
    if (ORIGINAL[k] === undefined) delete process.env[k];
    else process.env[k] = ORIGINAL[k];
  }
});

function rsaPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

describe('sessionKeys', () => {
  beforeEach(() => {
    process.env.JWT_SECRET = 's'.repeat(48);
    delete process.env.JWT_PRIVATE_KEY;
    delete process.env.JWT_PUBLIC_KEY;
  });

  test('without a key pair, tokens stay HS256 with JWT_SECRET', () => {
    expect(signingKey().algorithm).toBe('HS256');
    const token = signAccessToken('user-1', 3, 'tenant');
    expect(jwt.decode(token, { complete: true }).header.alg).toBe('HS256');
    expect(verifySessionToken(token)).toMatchObject({
      id: 'user-1', token_version: 3, aud: 'tenant',
    });
  });

  test('with a key pair, access tokens are RS256 and verify via the public key', () => {
    const { privatePem, publicPem } = rsaPair();
    process.env.JWT_PRIVATE_KEY = privatePem.replace(/\n/g, '\\n');
    process.env.JWT_PUBLIC_KEY = publicPem.replace(/\n/g, '\\n');

    const token = signAccessToken('user-1', 3, 'tenant');
    expect(jwt.decode(token, { complete: true }).header.alg).toBe('RS256');
    expect(verifySessionToken(token)).toMatchObject({
      id: 'user-1', token_version: 3, aud: 'tenant',
    });
  });

  test('derives the public key from the private key when JWT_PUBLIC_KEY is omitted', () => {
    const { privatePem } = rsaPair();
    process.env.JWT_PRIVATE_KEY = privatePem;
    const token = signAccessToken('user-2', 1, 'platform');
    expect(verifySessionToken(token)).toMatchObject({ id: 'user-2', aud: 'platform' });
  });

  test('refuses legacy HS256 tokens once RS256 signing is enabled', () => {
    const { privatePem } = rsaPair();
    process.env.JWT_PRIVATE_KEY = privatePem;
    const legacy = jwt.sign({ id: 'user-1', token_version: 1 }, process.env.JWT_SECRET);
    expect(() => verifySessionToken(legacy)).toThrow(/HS256/);
  });

  test('rejects a token signed with a different RSA key', () => {
    const { privatePem } = rsaPair();
    const other = rsaPair();
    process.env.JWT_PRIVATE_KEY = privatePem;
    const forged = jwt.sign({ id: 'user-1', token_version: 1 }, other.privatePem, { algorithm: 'RS256' });
    expect(() => verifySessionToken(forged)).toThrow();
  });

  test('keyProblem accepts a matching pair and explains broken config', () => {
    const { privatePem, publicPem } = rsaPair();
    process.env.JWT_PRIVATE_KEY = privatePem;
    process.env.JWT_PUBLIC_KEY = publicPem;
    expect(keyProblem()).toBeNull();

    const other = rsaPair();
    process.env.JWT_PUBLIC_KEY = other.publicPem;
    expect(keyProblem()).toMatch(/does not match/);

    delete process.env.JWT_PRIVATE_KEY;
    process.env.JWT_PUBLIC_KEY = publicPem;
    expect(keyProblem()).toMatch(/without JWT_PRIVATE_KEY/);

    process.env.JWT_PRIVATE_KEY = 'not a key';
    expect(keyProblem()).toBeTruthy();
  });
});
