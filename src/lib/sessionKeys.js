'use strict';
// Session JWT keys.
//
// With JWT_PRIVATE_KEY configured, session tokens are signed RS256 and
// verified with the matching public key, so the frontend can verify cookies
// with JWT_PUBLIC_KEY alone and never holds the signing secret. Without it,
// HS256 with JWT_SECRET remains the fallback for local dev, tests and
// deployments that have not moved to a key pair yet.

const crypto = require('crypto');
const jwt = require('jsonwebtoken');

function normalizePem(raw) {
  return String(raw || '').trim().replace(/\\n/g, '\n');
}

let cache = { privateRaw: null, publicRaw: null, privateKey: null, publicKey: null };

function rsaKeys() {
  const privateRaw = normalizePem(process.env.JWT_PRIVATE_KEY);
  const publicRaw = normalizePem(process.env.JWT_PUBLIC_KEY);
  if (privateRaw !== cache.privateRaw || publicRaw !== cache.publicRaw) {
    let privateKey = null;
    let publicKey = null;
    if (privateRaw) {
      privateKey = crypto.createPrivateKey(privateRaw);
      if (privateKey.asymmetricKeyType !== 'rsa') {
        throw new Error('JWT_PRIVATE_KEY must be an RSA private key');
      }
    }
    if (publicRaw) {
      publicKey = crypto.createPublicKey(publicRaw);
      if (publicKey.asymmetricKeyType !== 'rsa') {
        throw new Error('JWT_PUBLIC_KEY must be an RSA public key');
      }
    }
    if (privateKey && !publicKey) publicKey = crypto.createPublicKey(privateKey);
    cache = { privateRaw, publicRaw, privateKey, publicKey };
  }
  return cache;
}

/** Key + algorithm for jwt.sign(); RS256 once a private key is configured. */
function signingKey() {
  const { privateKey } = rsaKeys();
  if (privateKey) return { key: privateKey, algorithm: 'RS256' };
  return { key: process.env.JWT_SECRET, algorithm: 'HS256' };
}

/** Verify a session JWT, pinning the algorithm to the configured key. */
function verifySessionToken(token) {
  const { privateKey, publicKey } = rsaKeys();
  const decoded = jwt.decode(token, { complete: true });
  const alg = decoded && decoded.header && decoded.header.alg;
  if (alg === 'RS256') {
    if (!publicKey) throw new Error('RS256 token but no JWT key configured');
    return jwt.verify(token, publicKey, { algorithms: ['RS256'] });
  }
  if (alg === 'HS256') {
    // Once RS256 signing is enabled, legacy HS256 tokens are not accepted:
    // knowing JWT_SECRET must not be enough to mint a session.
    if (privateKey) throw new Error('HS256 token rejected while RS256 signing is enabled');
    return jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
  }
  throw new Error('Unsupported token algorithm');
}

/** Startup validation for JWT_PRIVATE_KEY / JWT_PUBLIC_KEY. */
function keyProblem() {
  try {
    const { privateRaw, publicRaw, privateKey } = rsaKeys();
    if (publicRaw && !privateRaw) return 'JWT_PUBLIC_KEY is set without JWT_PRIVATE_KEY';
    if (privateKey && publicRaw) {
      const derived = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
      const configured = crypto.createPublicKey(publicRaw).export({ type: 'spki', format: 'der' });
      if (!derived.equals(configured)) return 'JWT_PUBLIC_KEY does not match JWT_PRIVATE_KEY';
    }
    return null;
  } catch (err) {
    return err.message;
  }
}

module.exports = { signingKey, verifySessionToken, keyProblem };
