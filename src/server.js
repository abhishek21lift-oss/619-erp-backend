// src/server.js
// MY PT STUDIO API — consolidated v2 + v3 entry point
// ───────────────────────────────────────────────────
// STARTUP ENV CHECKS — fail fast with clear messages
// ───────────────────────────────────────────────────
// Initialise error monitoring before anything else so Sentry can
// auto-instrument Express/pg. No-op unless SENTRY_DSN is set.
const Sentry = require('./instrument');
require('dotenv').config();

const logger = require('./lib/logger');
const { rlsEnforcementEnabled } = require('./lib/tenantRlsFlag');

// Define isProd early — used in env checks below and throughout the file
const isProd = (process.env.NODE_ENV || 'development') === 'production';

const REQUIRED_ENV = ['DATABASE_URL', 'JWT_SECRET', 'FRONTEND_URL'];
const missing = REQUIRED_ENV.filter(function(k) { return !process.env[k]; });
if (missing.length) {
  logger.fatal({ missing }, 'Missing required environment variables');
  console.error('  Set them in the deployment environment (Docker Compose / .env on the host).');
  process.exit(1);
}

if (process.env.JWT_SECRET.length < 32) {
  logger.fatal('JWT_SECRET is too short (minimum 32 characters). Use a strong random secret (96 hex chars recommended).');
  process.exit(1);
}

// RS256 key pair for session tokens. Optional for now (HS256 with JWT_SECRET
// stays the fallback), but a key that IS set and unreadable must fail at boot
// rather than turning every login into a 500.
const jwtKeyProblem = require('./lib/sessionKeys').keyProblem();
if (jwtKeyProblem) {
  logger.fatal({ problem: jwtKeyProblem }, 'JWT_PRIVATE_KEY / JWT_PUBLIC_KEY are set but unusable — refusing to start');
  process.exit(1);
}
if (isProd && !process.env.JWT_PRIVATE_KEY) {
  logger.warn(
    'JWT_PRIVATE_KEY is not set — session tokens are HS256, so the frontend needs JWT_SECRET. '
    + 'Configure a JWT_PRIVATE_KEY/JWT_PUBLIC_KEY pair to keep the signing secret off the frontend.'
  );
}

// Warn about missing recommended (non-fatal) vars so ops teams notice early.
// SUPABASE_URL / SUPABASE_SERVICE_KEY were removed from this list: no code
// path reads either one (the app reaches Postgres solely via DATABASE_URL +
// pg), so warning about them only pushed operators to provision a
// service_role key — which bypasses RLS entirely — that nothing consumes.
const RECOMMENDED_ENV = [
  'RP_ID',
  'WEBAUTHN_ORIGIN',
];
const missingRecommended = RECOMMENDED_ENV.filter(function(k) { return !process.env[k]; });
if (missingRecommended.length) {
  logger.warn({ missing: missingRecommended }, 'Recommended env vars not set — some features may be degraded');
}

// ── Hostinger credential key ────────────────────────────────────────────────
// HOSTINGER_TOKEN_KEY encrypts the Hostinger API token at rest. Unset is a
// supported state: the hosting console reports `not_configured` and offers a
// connect prompt, and nothing else in the app is affected.
//
// SET BUT MALFORMED is a different thing entirely, and it is why this is not
// folded into the list above. A key that is present and wrong means rows
// written under the real key become undecryptable, the console says
// "unreadable", and the operator's instinct is to look for a bug rather than a
// typo. Refusing to boot in production turns that into a message that names the
// variable, at the moment it can still be fixed. In development it warns,
// because a half-configured laptop should still start.
const hostingerKeyProblem = require('./lib/hostinger/crypto').keyProblem();
if (hostingerKeyProblem) {
  if (process.env.NODE_ENV === 'production') {
    logger.fatal({ problem: hostingerKeyProblem }, 'HOSTINGER_TOKEN_KEY is set but unusable — refusing to start');
    process.exit(1);
  }
  logger.warn({ problem: hostingerKeyProblem }, 'HOSTINGER_TOKEN_KEY is set but unusable — the hosting console will report not_configured');
}

// ── RLS cutover validation ───────────────────────────────────────────────────
// When TENANT_RLS_ENFORCE is on (default in production), the app_tenant role
// must be used for tenant requests, and a separate owner connection (ADMIN_DATABASE_URL)
// must exist for platform-wide operations. If both URLs are the same, the app
// connects as the table owner (postgres) which has BYPASSRLS, making all RLS
// policies ineffective. This check catches the misconfiguration at boot.
//
// The condition below must be the SAME predicate db/pool.js and
// middleware/auth.js use to decide whether enforcement is on, and it was not:
// this line tested the variable for truthiness while they test it against the
// string 'off'. The two disagreed in both directions, and both directions were
// wrong:
//
//   TENANT_RLS_ENFORCE | old guard fired? | enforcement actually on?
//   <unset>            | no               | YES  ← shipped the misconfiguration
//   'off'              | YES              | no   ← refused to boot when disabled
//
// Unset is the production default, so the check meant to catch "enforcement on
// with a single owner connection" was silent in precisely the configuration it
// existed to catch. The predicate now lives in lib/tenantRlsFlag.js and is
// imported by all three call sites, so they cannot drift apart again.
if (isProd && rlsEnforcementEnabled()) {
  const adminUrl = process.env.ADMIN_DATABASE_URL || process.env.DATABASE_URL;
  if (adminUrl === process.env.DATABASE_URL) {
    logger.fatal(
      'Refusing to start: TENANT_RLS_ENFORCE is enabled but ADMIN_DATABASE_URL is not set to a different connection string. '
      + 'The app_tenant role (migration 157) must be used for tenant traffic via DATABASE_URL, '
      + 'and the privileged owner role must be configured separately via ADMIN_DATABASE_URL '
      + 'for platform-wide operations (migrations, workers, super-admin console). '
      + 'See db/migrations/TENANT-RLS-PLAN.md for the rollout procedure.'
    );
    process.exit(1);
  }
}

// ── TRUST_PROXY validation ───────────────────────────────────────────────────
// The correct value depends on the deployment topology. The current production
// topology is: browser → nginx → frontend (Next.js rewrite) → backend = 2 hops.
// If TRUST_PROXY is not set to 2 in production with this topology,
// all req.ip will be the frontend container IP, collapsing rate-limit buckets.
if (isProd) {
  const trustProxy = (process.env.TRUST_PROXY || '').trim();
  if (trustProxy !== '2') {
    // `error`, not `warn`: with the wrong hop count every Security Centre row
    // and the per-IP login limiter record the frontend container's private
    // address instead of the client.
    logger.error(
      'TRUST_PROXY is not set to 2 in production. '
      + 'If the deployment topology includes nginx + Next.js rewrite (2 proxy hops), '
      + 'set TRUST_PROXY=2 so req.ip resolves to the real client IP. '
      + 'Incorrect value collapses all callers into one rate-limit bucket and neuters brute-force protection.'
    );
  }
}

// ── Email (SMTP) ────────────────────────────────────────────────────────────
// lib/email.js sends nothing at all unless SMTP_HOST, SMTP_USER and SMTP_PASS
// are ALL set. The reason that deserves a boot-time announcement rather than a
// line in a runbook is that it is invisible from every other angle: the
// service starts clean, passes its health check, serves every request, and
// silently drops admin invitations, password-reset links and the Control
// Centre's "email them a link". /auth/forgot-password even answers "if the
// email exists, a reset link has been sent" — it must not reveal whether an
// address is registered — so the first symptom is a person who cannot get
// back into their account and no log line explaining why.
//
// Warned, never fatal — deliberately unlike the R2 check below. R2 silently
// destroys uploaded files, so refusing to boot is the lesser harm. Email being
// down does not lose data: check-ins, billing and client management all work
// fine without it. Taking the whole platform offline over a mail typo would be
// a bigger outage than the one it prevents.
const emailConfig = require('./lib/email').describeConfig();
if (emailConfig.state === 'partial') {
  // Always an outright mistake — somebody set some of them and stopped.
  logger.error(
    { set: emailConfig.set, missing: emailConfig.missing },
    'SMTP is PARTIALLY configured, so no email will be sent at all. '
    + 'Invitations, password resets and set-password links will fail silently. '
    + 'Set all three, or none.'
  );
} else if (emailConfig.state === 'absent') {
  // In development this is the ordinary case and only worth a note. In
  // production it means password recovery does not work for anyone.
  const log = isProd ? logger.error : logger.warn;
  log.call(
    logger,
    { missing: emailConfig.missing },
    isProd
      ? 'SMTP is not configured in production — nobody can recover a password '
        + 'and no invitation will arrive. Verify with `npm run verify:smtp <address>`.'
      : 'SMTP is not configured — outgoing email is disabled (normal in local development).'
  );
}

// Having all three variables set only means something was typed into them. It
// does not mean the host answers, the mailbox exists, or the password is
// right — and nothing downstream will tell you, because every failure on the
// password-reset path is invisible by design: the endpoint must answer the
// same whether or not an address is registered, so a dead mailbox looks
// exactly like a working one until somebody reports a missing email.
//
// So the credentials are proved at boot, once, and the answer goes in the
// deploy log whether or not anyone thinks to look. Nothing is sent — this is
// an SMTP handshake and AUTH, no message.
//
// Non-fatal, and deliberately not awaited: mail being misconfigured must not
// stop a studio taking check-ins, and the port must not wait on a network
// round-trip to a third party.
if (emailConfig.state === 'configured') {
  require('./lib/email').verifyConnection()
    .then(function(r) {
      if (r.ok) {
        logger.info({ host: r.host, port: r.port, user: r.user, from: r.from },
          'SMTP verified at boot — credentials accepted, outgoing email should work');
      } else {
        logger.error(
          { reason: r.reason, err: r.message, response: r.response, diagnosis: r.diagnosis,
            host: r.host, port: r.port, user: r.user, from: r.from },
          'SMTP FAILED verification at boot — password resets and invitations will NOT arrive'
        );
      }
    })
    .catch(function(err) {
      logger.error({ err: err.message }, 'SMTP boot verification could not run');
    });
}

// ── Cloudflare R2 object storage ────────────────────────────────────────────
// lib/fileStorage.js falls back to local disk whenever R2 is not fully
// configured. In a container the filesystem is ephemeral, so that fallback
// silently destroys every uploaded file — signed consent PDFs, PAR-Q forms,
// avatars — on the next deploy or restart, with nothing in the logs to show
// for it.
//
// Partial configuration is always a mistake, so it is fatal in every
// environment. A complete absence of R2 config is fatal in production only,
// where the ephemeral-disk fallback is never the intended behaviour; local dev
// keeps working on disk untouched.
const R2_VARS = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'];
const r2Set = R2_VARS.filter(function(k) { return Boolean(process.env[k]); });

if (r2Set.length > 0 && r2Set.length < R2_VARS.length) {
  logger.fatal(
    { set: r2Set, missing: R2_VARS.filter(function(k) { return !process.env[k]; }) },
    'R2 object storage is partially configured — uploads would silently fall back to ephemeral local disk. Set all three R2 variables, or none.'
  );
  process.exit(1);
}

if (isProd && r2Set.length === 0) {
  logger.fatal(
    { required: R2_VARS },
    'R2 object storage is not configured in production — uploaded consent PDFs, PAR-Q forms and avatars would be written to ephemeral disk and lost on every deploy.'
  );
  process.exit(1);
}

// ── Security controls default to ON in production ───────────────────────────
//
// Three controls ship behind an env flag so they can be rolled out
// deliberately (see db/migrations/TENANT-RLS-PLAN.md). Each is read at the
// point of use as `!== 'off'` (src/lib/tenantRlsFlag.js,
// src/middleware/platformAuth.js, src/middleware/tenant.js), so an unset
// value means ON. The boot guard below is stricter: in production the value
// must be unset, 'on', or 'off'. A typo, an empty string, "true", "1" or "ON"
// is refused rather than coerced into ON or silently read as OFF.
//
// For NEW production deployments, these default to ON for security.
// `TENANT_RLS_ENFORCE` and `SUPER_ADMIN_REQUIRE_MFA` may be explicitly set to
// 'off' for a staged rollout (with the prerequisites below); the boot guard
// logs a warning. `PLATFORM_SESSION_ENFORCE` may not: 'off' is fatal in
// production because it makes tenant and platform sessions indistinguishable.
// The value must be unset, 'on', or 'off' in production; TENANT_RLS_ENFORCE
// additionally accepts 'strict' for the fail-closed cutover.
//
// ── Before deploying with these set ─────────────────────────────────────────
//
// Each flag has a prerequisite, and turning one on without it is the outage
// this check is meant to prevent — so they are stated here rather than in a
// runbook nobody opens at 2am:
//
//   TENANT_RLS_ENFORCE      Safe to turn on as-is. Until DATABASE_URL points
//                           at the app_tenant role (migration 157), this only
//                           wraps queries in a set_config transaction; the
//                           connecting role still owns the tables and bypasses
//                           RLS, so nothing changes but latency. That is
//                           exactly what measuring it in staging is for.
//
//   PLATFORM_SESSION_ENFORCE  Refuses platform tokens that carry no `aud`
//                           claim. Operators holding a session issued before
//                           migration 162 are signed out and must log in
//                           again — recoverable, but do it knowingly.
//
//   SUPER_ADMIN_REQUIRE_MFA The operator must have MFA enabled FIRST
//                           (user_profiles.mfa_enabled), or the platform
//                           console answers MFA_SETUP_REQUIRED to the only
//                           account that can reach it. The enrolment routes
//                           under /api/profile/mfa are never gated, so this
//                           is a lockout to recover from, not a deadlock —
//                           but it is still a lockout. Verify before enabling.
const SECURITY_FLAGS = [
  ['TENANT_RLS_ENFORCE', 'per-request tenant scoping of the data plane (app.org_id)'],
  ['PLATFORM_SESSION_ENFORCE', 'platform session audience checks on operator tokens'],
  ['SUPER_ADMIN_REQUIRE_MFA', 'two-factor requirement on the platform admin console'],
];

if (isProd) {
  const invalid = SECURITY_FLAGS
    .filter(function(f) {
      const val = process.env[f[0]];
      if (val === undefined) return false;
      // TENANT_RLS_ENFORCE has a third documented value: 'strict' makes the
      // process refuse to serve traffic unless the database proves isolation.
      // The other two flags are genuinely two-state.
      if (f[0] === 'TENANT_RLS_ENFORCE' && val === 'strict') return false;
      return val !== 'on' && val !== 'off';
    })
    .map(function(f) { return { flag: f[0], value: process.env[f[0]] }; });

  if (invalid.length) {
    logger.fatal(
      { invalid },
      'Refusing to start: security control has invalid value. '
      + 'Each flag must be either "on" or "off" (TENANT_RLS_ENFORCE may also be '
      + '"strict"), or unset to default to "on".'
    );
    process.exit(1);
  }

  const disabled = SECURITY_FLAGS
    .filter(function(f) { return process.env[f[0]] === 'off'; })
    .map(function(f) { return { flag: f[0], protects: f[1] }; });

  if (disabled.length) {
    logger.warn(
      { disabled },
      'Security controls explicitly disabled via env. This is intended only for staged rollout. '
      + 'New production deployments should not disable these.'
    );
  }
}

// ── Redis must be configured in production for rate limiting ────────────────
//
// The default in-process store multiplies limits by replica count, making
// brute-force protection ineffective. Redis is already a hard dependency for
// BullMQ workers, so this adds no new infrastructure.
//
// If Redis is unavailable, the app will log a warning but continue with
// per-process limits. For production, we require Redis to be configured.
//
// If Redis is configured but unreachable mid-request, rate limiting will
// temporarily fall back to in-process storage rather than failing requests.
if (isProd && !require('./lib/redis').isConfigured()) {
  logger.fatal(
    'Redis must be configured in production for rate limiting. '
    + 'Set REDIS_URL or REDIS_HOST/REDIS_PORT/etc. environment variables.'
  );
  process.exit(1);
}

// ── Platform session audience must be enforced in production ────────────────
//
// PLATFORM_SESSION_ENFORCE must be unset or explicitly 'on' in production.
// If set to 'off', platform and tenant sessions become indistinguishable.
// This would allow a tenant session (cookie) to drive the control plane.
if (isProd && process.env.PLATFORM_SESSION_ENFORCE === 'off') {
  logger.fatal(
    'PLATFORM_SESSION_ENFORCE must not be set to "off" in production. '
    + 'Unset it to allow the default (ON) behavior, or explicitly set to "on".'
  );
  process.exit(1);
}

const express   = require('express');
const cors      = require('cors');
const helmet    = require('helmet');
const compression = require('compression');
const rateLimit     = require('express-rate-limit');
const { ipKeyGenerator } = require('express-rate-limit');
const { makeStore } = require('./lib/rateLimitStore');
const { aiLimiter } = require('./middleware/aiRateLimit');
const cookieParser  = require('cookie-parser');

const { errorHandler, notFound } = require('./middleware/errorHandler');
const { auth }                   = require('./middleware/auth');
const { requireTrainer, requireClient } = require('./middleware/rbac');
const { requireSuperAdmin, requireSuperAdminMfa } = require('./middleware/tenant');
const { requirePlatformOwner } = require('./middleware/platformAuth');

// The control plane's guard chain, named once.
//
// requireSuperAdmin is the ROLE check and stays where it was; requirePlatformOwner
// is the BOUNDARY — explicit grant (platform_owners, migration 161), platform
// session audience, and no impersonation. Both, in that order, so the cheap
// synchronous check refuses the common case before the grant lookup runs.
//
// Written as one array rather than repeated at each mount so the platform
// surface cannot end up with two different definitions of who may reach it.
const PLATFORM_GUARD = [auth, requireSuperAdmin, requireSuperAdminMfa, requirePlatformOwner];
const { requireFeature }         = require('./lib/features');
const { requireAiQuota }         = require('./lib/aiQuota');

// Feature gating for tenant-facing routers.
//
// requireFeature() reads req.user, so it MUST run after auth — mounted before
// it, the guard sees no user and returns next(), enforcing nothing while
// looking wired. Most routers apply auth per-route rather than globally, so
// the gate brings its own. auth is stateless (verify token, load user) and
// safe to run twice.
//
// Only non-core, sellable capabilities are gated. Deliberately NOT gated:
// auth, subscription and payments (a studio must always be able to sign in
// and pay, whatever else is switched off), clients and sessions (is_core in
// the registry, never disableable), and anything whose feature key does not
// map cleanly to a whole mount.
//
// Every feature currently seeds default_enabled = true with no plan gating,
// so this changes nothing for anyone until an operator turns something off in
// the Control Centre — which is the point of the toggle existing.
const gate = (key) => [auth, requireFeature(key)];

// The same feature gate, plus a role gate.
//
// gate() checks that the STUDIO has a feature switched on. It does not check
// who is asking, and a feature flag is not an authorisation decision. Handlers
// behind gate() then scope by organization_id, which bounds the studio and
// says nothing about the role — so a `member` (the account client activation
// creates for a gym client) satisfied every check and read staff data.
//
// Found by memberEscalation.authz.test.js, which drives a real member session
// at every mount. GET /api/invoices returned every invoice in the studio —
// other clients' names, invoice numbers and amounts — and GET
// /api/reports/monthly returned the studio's revenue: it self-scopes for a
// trainer via `role === 'trainer'`, so a member fell through the branch with
// no filter at all.
//
// Use this for any mount whose data belongs to the studio rather than to the
// person asking.
const studioGate = (key) => [auth, requireTrainer, requireFeature(key)];

const app  = express();
const PORT = Number(process.env.PORT) || 5000;
const NODE_ENV = process.env.NODE_ENV || 'development';

// Behind nginx / a CDN / a load balancer — trust the proxy hops in front of us
// so req.ip is the real client and rate-limit keys aren't bucketed to one IP.
//
// The correct value is the NUMBER OF PROXIES in front of this process, and it
// depends on the deployment topology: one proxy is 1, a CDN in front of it is
// 2. Setting it too low makes req.ip an infrastructure address, which collapses
// every caller into a single rate-limit bucket and neuters the login
// brute-force protection below. Overridable so the value can match the actual
// topology without a code change; verify by logging req.ip in production and
// confirming it matches real client addresses.
const TRUST_PROXY = (() => {
  const raw = (process.env.TRUST_PROXY || '').trim();
  if (!raw) return 1;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : raw; // number of hops, or an express-compatible string
})();
app.set('trust proxy', TRUST_PROXY);
app.disable('x-powered-by');

// ────────────────────────
// SECURITY
// ────────────────────────
app.use(helmet({
  // H-01: strict CSP for a JSON API (no scripts/styles served here)
  contentSecurityPolicy: {
    directives: {
      defaultSrc:     ["'none'"],
      scriptSrc:      ["'none'"],
      styleSrc:       ["'none'"],
      imgSrc:         ["'self'"],
      connectSrc:     ["'self'"],
      frameAncestors: ["'none'"],
      formAction:     ["'none'"],
    },
  },
  crossOriginResourcePolicy: { policy: 'same-origin' },
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  hsts: { maxAge: 31536000, includeSubDomains: true, preload: true },
}));

// ────────────────────────
// CORS
// ────────────────────────
function validOrigin(origin) {
  if (!origin) return null;
  const trimmed = origin.trim();
  try {
    const url = new URL(trimmed);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('invalid protocol');
    return url.origin;
  } catch {
    logger.warn({ origin: trimmed }, 'Ignoring invalid CORS origin');
    return null;
  }
}

const allowedOrigins = [
  ...(process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(',').map(validOrigin) : []),
  validOrigin(process.env.FRONTEND_URL),
  // M-04: localhost only allowed in development — not in production builds
  ...(!isProd ? ['http://localhost:3000', 'http://127.0.0.1:3000'] : []),
].filter(Boolean);

app.use(cors({
  origin: function(origin, cb) {
    if (!origin) return cb(null, true);
    if (allowedOrigins.includes(origin)) return cb(null, true);
    logger.warn({ origin }, 'CORS blocked origin');
    return cb(new Error('CORS: origin not allowed'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  // No tenant header. A request's organization is read from the session
  // (req.user.organization_id) and nothing the browser sends can name it —
  // see lib/tenant-db.js.
  // X-Portal selects WHICH portal cookie a request speaks as; it never grants
  // access on its own (the session's role and audience are still enforced).
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Portal'],
}));

// ────────────────────────
// RAZORPAY WEBHOOK (raw body — must be before json middleware)
// ────────────────────────
// H-06: route registers its own express.raw() parser so signature can be verified
app.use('/api/webhooks/razorpay', require('./routes/razorpay-webhook'));

// Say this once, at boot, where an operator will see it. The endpoint verifies
// signatures and acknowledges payment events, but nothing writes them to the
// ledger (there is no gateway column on pt_payments yet). Configuring the
// webhook secret is exactly the state in which someone might also switch on
// online checkout, and the only other trace would be an error line per event.
if (process.env.RAZORPAY_WEBHOOK_SECRET) {
  logger.warn(
    'Razorpay webhook is configured, but gateway payments are acknowledged and logged, NOT written to the ledger. Do not enable online checkout until recording is implemented.'
  );
}

// ────────────────────────
// WHATSAPP GATEWAY WEBHOOK (raw body — must be before json middleware)
// ────────────────────────
// Same reason as Razorpay above: the HMAC covers the RAW body, so anything that
// parses and re-serialises the JSON first changes the bytes and every signature
// fails. The route registers its own express.raw() parser.
//
// Reached only from the gateway container over the Docker network, but mounted
// on the public app all the same — so it is signed, timestamped against a ±5
// minute window, and idempotent. Network position is a defence, never the only
// one.
app.use('/api/webhooks/whatsapp', require('./routes/whatsapp-webhook'));

// ────────────────────────
// BODY PARSING
// ────────────────────────
// ── The three endpoints that carry an image inside JSON ─────────────────────
//
// 100kb is the right default and stays the default. But three endpoints take a
// base64 data URL in the body, and base64 inflates bytes by a third:
//
//   POST /api/pt-os/clients/:id/photo        the client's profile photo
//   POST /api/progress/progress-photos       progress photos
//   POST /api/pt-os/informed-consent/:id/sign  the signature image
//
// The client photo is cropped and re-encoded browser-side to 800px JPEG at
// q0.8 before it is sent, which sounds small and is not. Measured in Chromium
// on an 800x800 canvas, as the JSON body actually posted:
//
//   smooth gradient   14 KB     (best case for JPEG)
//   detailed / noisy  529 KB    (worst case)
//
// A photograph of a person — hair, skin texture, a background — sits near the
// noisy end. So this limit rejected the request with 413 before the route ran,
// and it had done so since the feature shipped: the new-client flow posts to
// the same endpoint, which is why no client in the database has a photo.
//
// Raised only for these paths, matched exactly. Everything else keeps 100kb.
const imageJson = express.json({ limit: '4mb' });
//
// Signatures too. A signature pad exports at the screen's pixel density, and
// production holds signatures up to 53 KB each. The PAR-Q consent POST
// carries two (84 KB combined on record, against a 100 KB limit), and every
// Informed Consent wizard step PATCHes the client's signature: both were one
// longer signature away from a 413 on a legal record.
//
// Each entry names its method: a PATCH to a consent is not a licence for a
// 4mb POST to the same path.
const IMAGE_JSON_PATHS = [
  ['POST', /^\/api\/pt-os\/clients\/[^/]+\/photo$/],
  ['POST', /^\/api\/progress\/progress-photos$/],
  // A posture assessment can carry three view photographs in one save.
  ['POST', /^\/api\/progress\/posture-assessments$/],
  ['PATCH', /^\/api\/progress\/posture-assessments\/[^/]+$/],
  ['POST', /^\/api\/pt-os\/informed-consent\/[^/]+\/sign$/],
  ['PATCH', /^\/api\/pt-os\/informed-consent\/[^/]+$/],
  ['POST', /^\/api\/pt-os\/parq\/forms\/[^/]+\/consent$/],
  // The client's remote signing link posts the same two signatures from a
  // phone, with no session — same reason, different door.
  ['POST', /^\/api\/public\/form-signing\/[^/]+$/],
  // The member's own profile photo (client-portal.routes.js).
  ['POST', /^\/api\/me\/photo$/],
];
app.use((req, res, next) => (
  IMAGE_JSON_PATHS.some(([method, re]) => req.method === method && re.test(req.path))
    ? imageJson(req, res, next)
    : next()
));

// L-06: 100kb default for everything else
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true, limit: '100kb' }));
// body-parser 2 leaves req.body undefined when it parses nothing; handlers
// across the app read req.body.<field> directly, so keep the express-4
// guarantee that a request without a parsed body still has an object.
app.use((req, res, next) => {
  if (req.body === undefined) req.body = {};
  next();
});
app.use(cookieParser());
app.use(compression());
app.use('/uploads', require('./routes/uploads'));

// ────────────────────────
// ORIGIN / REFERER CHECK (defense-in-depth)
// ────────────────────────
const { originCheck } = require('./middleware/originCheck');
app.use('/api/', originCheck);

// ────────────────────────
// INPUT SANITIZATION
// ────────────────────────
const { sanitizeBody, sanitizeQuery } = require('./middleware/sanitize');
app.use(sanitizeBody);
app.use(sanitizeQuery);

// ────────────────────────
// REQUEST ID
// ────────────────────────
const requestId = require('./middleware/requestId');
app.use(requestId);

// The build, on every response. A browser tab, a curl, or a bug report
// screenshot then carries the commit it was served by — which is the evidence
// that is always missing when someone says "it still happens on my machine".
// Set once at module load; it cannot change while the process runs.
const RELEASE_HEADER = require('./lib/release').releaseInfo();
app.use(function appVersionHeader(req, res, next) {
  res.setHeader('x-app-version', `${RELEASE_HEADER.version}+${RELEASE_HEADER.sha}`);
  res.setHeader('x-api-contract', String(RELEASE_HEADER.contract));
  next();
});

// ────────────────────────
// STRUCTURED REQUEST LOGGER
// ────────────────────────
const httpMetrics = require('./modules/command-center/httpMetrics');

app.use(function(req, res, next) {
  const start = Date.now();
  res.on('finish', function() {
    const ms = Date.now() - start;
    if (req.path.startsWith('/api/')) {
      // Feed the Command Center's latency ring from the timing that already
      // happens here rather than adding a second middleware doing the same
      // work — two timers would double the cost and could disagree with these
      // logs the moment someone edits one of them.
      //
      // req.route?.path is the MATCHED route ('/:id'), so the key is
      // '/api/clients/:id' and not a distinct endpoint per client id. Falls
      // back to the raw path for 404s, which have no matched route. Never
      // allowed to break the response.
      try {
        const matched = req.route?.path
          ? `${req.baseUrl || ''}${req.route.path}`
          : req.path;
        httpMetrics.record(req.method, matched, res.statusCode, ms);
      } catch { /* metrics must never affect a response */ }

      logger.info({
        method: req.method,
        url: req.originalUrl,
        status: res.statusCode,
        ms: ms,
        req_id: req.id,
        query: Object.keys(req.query).length ? req.query : undefined,
      }, '%s %s %d %dms', req.method, req.originalUrl, res.statusCode, ms);
    }
  });
  next();
});

// ────────────────────────
// HEALTH CHECK
// ────────────────────────
app.get('/', function(req, res) {
  // Was a hardcoded '3.0.0' that no deploy had ever changed and nothing could
  // change, because nothing wrote it.
  const release = require('./lib/release').releaseInfo();
  res.json({ status: 'ok', app: 'MY PT STUDIO API', version: release.version, sha: release.sha });
});

app.get('/api/health', async function(req, res) {
  const { sendHealthResponse } = require('./lib/health');
  return sendHealthResponse(req, res);
});



// ────────────────────────
// RATE LIMITING
// ────────────────────────
// Global IP-based limiter (catches unauthenticated traffic)
const apiLimiter = rateLimit({
  store: makeStore('api'),
  passOnStoreError: true,
  windowMs: 15 * 60 * 1000,
  max: isProd ? 2000 : 5000,
  standardHeaders: true,
  legacyHeaders: false,
});

// M-05: per-user limiter applied after auth so shared IPs don't block each other
const userApiLimiter = rateLimit({
  store: makeStore('user'),
  passOnStoreError: true,
  windowMs: 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id ?? ipKeyGenerator(req.ip),
  skip: (req) => !req.user,
  message: { error: 'Too many requests. Please slow down.' },
});

// ── Credential endpoints ──────────────────────────────────────────────────
//
// Three limiters in middleware/authRateLimit.js, keyed on identity, address
// and device, replacing one instance that was keyed on the IP and shared
// between login and refresh. A gym has one public IP; thirty attempts per
// quarter-hour was thirty for the whole building, and automatic token renewals
// spent that budget without anyone touching a keyboard. See that file's header.
const {
  loginIdentityLimiter, loginIpLimiter, refreshLimiter,
} = require('./middleware/authRateLimit');

const registerLimiter = rateLimit({
  store: makeStore('register'),
  passOnStoreError: true,
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many account creation attempts. Please wait 15 minutes.' },
});

app.use('/api/', apiLimiter);

// Both login limiters on every credential path, in this order: the per-account
// budget is the brute-force control and should be the one that answers, and
// the per-address ceiling behind it catches one host working through a list.
const LOGIN_PATHS = [
  '/api/auth/login', '/api/v1/auth/login',
  '/api/auth/google-login', '/api/v1/auth/google-login',
  '/api/auth/google-link', '/api/v1/auth/google-link',
];
for (const p of LOGIN_PATHS) {
  app.use(p, loginIdentityLimiter);
  app.use(p, loginIpLimiter);
}
app.use('/api/v1/auth/forgot-password', registerLimiter);
app.use('/api/v1/auth/reset-password',  registerLimiter);
app.use('/api/auth/forgot-password', registerLimiter);
app.use('/api/auth/reset-password',  registerLimiter);
// Its OWN budget and its own store prefix. Sharing `login`'s prefix meant a
// counter shared with sign-in, so a browser renewing its access token every
// fifteen minutes consumed the studio's ability to sign in at all.
app.use('/api/v1/auth/refresh',      refreshLimiter);
app.use('/api/auth/refresh',         refreshLimiter);


// ────────────────────────
// v2 ROUTES (production)
// ────────────────────────

// ROUTE INTEGRITY NOTE (R-01):
// /api/auth and /api/v1/auth both mount the same router intentionally.
// /api/v1/auth exists for legacy mobile app callers. Any changes to auth
// behaviour must be tested against both URL prefixes.
// Unauthenticated marketing data (plan catalogue + platform aggregates) for the
// public landing page. Aggregate-only — no per-tenant values are exposed.
app.use('/api/public',            require('./routes/public'));
// Read-only calendar subscription per trainer. Token-authenticated, no login:
// calendar clients cannot send one. See routes/calendar-feed.js.
app.use('/api/public',            require('./routes/calendar-feed'));
// Remote screening: an online client signs their PAR-Q and consent on their
// own phone, before they have a login. The single-use token IS the credential.
app.use('/api/public/form-signing', require('./routes/form-signing'));

// Public by design: an invited admin has no password yet, so nothing here can
// require one. The single-use hashed token IS the credential — see
// routes/invitations.js for why every rejection returns the same shape.
app.use('/api/invitations',       require('./routes/invitations'));
// Public for the same reason: a client activating their login has no password
// yet. The single-use hashed token IS the credential — see
// routes/client-activation.js, which holds every rejection to one shape.
app.use('/api/client-activation', require('./routes/client-activation'));
// Self-serve trial signup. Deliberately unauthenticated: the whole point is
// that the applicant does not have an account yet.
app.use('/api/registrations',     require('./routes/registrations'));
app.use('/api/auth',              require('./routes/auth'));
app.use('/api/auth',              require('./routes/auth-google'));
app.use('/api/auth/webauthn',     require('./routes/auth-webauthn'));
// Native Android device credentials: fingerprint / strong-face sign-in for the
// WebView shell. Separate from the WebAuthn router because the ceremony is a
// plain ECDSA signature over a server challenge, not a FIDO2 assertion.
app.use('/api/auth/device',       require('./routes/auth-device'));
app.use('/api/v1/auth',           require('./routes/auth'));
app.use('/api/v1/auth',           require('./routes/auth-google'));
app.use('/api/v1/auth/webauthn',  require('./routes/auth-webauthn'));
app.use('/api/v1/auth/device',    require('./routes/auth-device'));
app.use('/api/profile',           require('./routes/profile'));
// Read-only: the caller's own studio's feature flags. Additive — nothing that
// existed before this route consults it (see lib/features.js).
app.use('/api/features',          require('./routes/features'));
// The studio's side of support. Scoped to the caller's own organization with
// no request-controlled org parameter; internal operator notes are excluded by
// lib/support.TENANT_MESSAGE_SQL. Deliberately NOT feature-gated — a studio
// must always be able to reach us, whatever else is switched off.
// requireTrainer, not bare auth. routes/support.js mounts `router.use(auth)` and
// then scopes every handler by organization_id — which bounds the STUDIO but
// says nothing about the ROLE. A `member` (the account client activation
// creates for a gym client) passed that filter and could list every support
// ticket the studio had raised — subject, category, priority, status and
// created_by_name — and open new ones in the studio's name. These are the
// studio's private correspondence with the platform: billing disputes,
// operational complaints, and whatever a frustrated owner typed at midnight.
//
// Found by memberEscalation.authz.test.js, which drives a real member session
// at every mount; the audit asked for that test by name (Section 11).
// src/app/(chrome)/support/page.tsx is the only caller and lives in the staff
// shell, so no client-facing screen loses anything.
app.use('/api/support',           auth, requireTrainer, require('./routes/support'));
app.use('/api/subscription',      require('./routes/subscription'));
// Global top-nav search. Carries its own rate limiter (see routes/search.js),
// so it is deliberately NOT wrapped in userApiLimiter — debounced typing would
// otherwise consume the shared per-user budget that real API calls need.
// requireTrainer: search fans out across the studio's clients. Its own
// narrowing used to be `role === 'trainer' ? trainer_id : null`, so a member
// fell through that branch with NO narrowing and searched the whole studio.
// The narrowing is gone (the trainer owns the studio) and the guard is what
// keeps a member out.
app.use('/api/search',            auth, requireTrainer, require('./routes/search'));

// ONE router, deliberately. This mount used to carry a second file,
// routes/client-actions.js, whose thirteen endpoints read and wrote the legacy
// `clients` table — a table with no organization_id column, so nothing mounted
// on it could be tenant-scoped at all. It was unreachable in practice (the
// table is empty, so every handler 404'd, and two of the tables it wrote to no
// longer exist) and nothing called it, but "unreachable" was an accident of
// there being no rows rather than a property of the code. Deleted; the
// org-scoped equivalents live under /api/pt-os/clients.
// See src/__tests__/clients.legacy-table.test.js, which fails if anything
// mounted here starts reading that table again.
// /api/clients is retired. It was a second HTTP surface over pt_clients — the
// legacy `clients` table it was named after was dropped by migration 170 and
// nothing has read it since. Four of its seven endpoints duplicated a pt-os
// handler over the same rows; the other three (search, :id/attendance,
// :id/payments) moved to /api/pt-os/clients, where the rest of the client API
// already lived. Removed outright rather than left as an alias: two URLs for
// one resource is how the duplication started.

// /api/trainers (staff CRUD with per-trainer revenue) and /api/leave (staff
// leave requests) are gone with the staff roles: a studio has exactly one
// trainer, so there is no team to manage. The trainer's own profile is read
// through GET /api/pt-os/trainers.
// Manual UTR verification payments. MUST be mounted before the finance ledger
// router below: that one owns DELETE /:id and a bare /:id would otherwise
// swallow /api/payments/upi/... before this router ever sees it.
app.use('/api/payments/upi',      userApiLimiter, require('./routes/upi-payments'));
app.use('/api/payments',          userApiLimiter, auth, requireTrainer, require('./routes/payments'));
app.use('/api/attendance',        auth, requireTrainer, ...gate('attendance'), require('./routes/attendance'));

// ROUTE INTEGRITY NOTE (R-03) — SUPERSEDED, and deliberately reversed.
//
// This note used to read: "New pages should use /api/v1/reports. Do not add
// endpoints to the legacy router — it will be removed once all consumers are
// migrated." That direction is no longer correct and following it would be a
// tenant-isolation regression, so /api/v1/reports has been deleted and THIS
// router is the one to build on.
//
// What changed is that the v3 model underneath /api/v1/reports was abandoned.
// It read members, payments and member_memberships; all three were empty, none
// had an organization_id column, and modules/reports carried no tenant filter
// of any kind — `GET /api/v1/reports/revenue` was `FROM payments p WHERE
// p.deleted_at IS NULL` behind auth + admin/manager, i.e. every studio's
// revenue to any studio's admin. This router scopes every query (see orgParam)
// and reads the clients / pt_* tables the product actually writes to.
//
// So "legacy" had it backwards: /api/reports is the tenant-safe, live
// implementation, and the migration target was the unsafe one. Do not
// reintroduce a v1 reports router without organization_id on its tables.
app.use('/api/reports',           userApiLimiter, ...studioGate('insights'), require('./routes/reports'));
// Canonical Insights — ONE source of truth (Metric Engine → Insights Engine).
// /api/reports above is the frozen compatibility surface delegating to the
// same engine; new clients must use these routes. Same guard, same feature.
app.use('/api/insights',         userApiLimiter, ...studioGate('insights'), require('./modules/insights/insights.routes'));

// studioGate, not gate: routes/expenses.js used to narrow with
// `if (req.user.role === 'trainer')` and apply the org filter inside that
// branch — so a member fell through it and got the studio's whole expense
// stats. Third instance of that fall-through after reports/monthly and
// search; a feature flag is not an authorisation decision.
app.use('/api/expenses',          ...studioGate('finance'), require('./routes/expenses'));

// /api/admin used to mount admin-reset.js: DELETE/DROP across every studio's
// data with no organization_id filter, behind nothing but an emailed code. No
// screen called it and it had never been used, so it is gone (Command Center
// audit 2026-09-28, CC-2; platformWipe.removed.test.js). The path stays a
// control-plane prefix in middleware/platformAuth.js.
app.use('/api/debug',             auth, requireTrainer, require('./routes/debug'));

// ── The Command Center API — the platform control plane ─────────────────────
//
// One router, mounted at two paths, guarded identically.
//
// `/api/platform` is the name the boundary actually has. `/api/super-admin`
// names a ROLE, and naming a security boundary after one of the facts that
// happens to satisfy it is how the two planes got conflated in the first
// place: every reader who saw the path concluded the rule was "is this user a
// super admin", which is precisely the single-string check migration 161 and
// middleware/platformAuth.js exist to stop being the whole story.
//
// The old path stays mounted, and stays mounted indefinitely rather than
// behind a deprecation window, because it is not only this repo's frontend
// that calls it — the mobile client ships compiled URLs, and an operator's
// bookmark is not something this repo can migrate. Both go through
// PLATFORM_GUARD, so there is one boundary with two names, not two doors.
const platformRoutes = require('./modules/platform/super-admin.routes');
app.use('/api/platform',          ...PLATFORM_GUARD, platformRoutes);
app.use('/api/super-admin',       ...PLATFORM_GUARD, platformRoutes);

// requireTrainer: the operations workspace behind eight (chrome) tabs —
// attendance, finance, settings, reports. Migration 174 gave module_records a
// tenant column and Phase 1 added orgWhere(), which bounds the studio; this
// bounds the role.
app.use('/api/modules',           auth, requireTrainer, require('./modules/operations/operations.routes'));

// ────────────────────────
// PREMIUM FEATURE ROUTES (v4)
// ────────────────────────
app.use('/api/qr',               ...gate('attendance'), require('./routes/qr-checkin'));
// requireTrainer: the handler already hides internal_/geo_/biometric_/feature_
// keys from non-admins, but system_settings carries NO organization_id at all
// (it is on tenantColumns' KNOWN_GAPS as per-studio keys inside a shared
// table), so the query is unfiltered by studio as well as by role.
app.use('/api/settings',          auth, requireTrainer, require('./routes/settings'));
app.use('/api/invoices',          ...studioGate('finance'), require('./routes/invoices'));
app.use('/api/workouts',          ...gate('programs'), require('./routes/workouts'));
// The Exercise Library has its own sellable key ('exercise_library', and its
// own nav entry). Gating it by 'programs' made the operator's library toggle
// hide the page while the API kept serving it — the entitlement hole this
// mount now closes.
app.use('/api/exercises',         ...gate('exercise_library'), require('./routes/exercises'));

// '/api/training' was mounted here — the training domain's prescription API
// (migrations 164-166), meant to replace '/api/workouts' once the UI was
// rebuilt. It never did. 193 archived that domain's session half after
// production showed workout_sessions was the real log, and 195 archived its
// program/template half for the same reason: nothing had been authored
// through it, and since 193 nothing downstream could assign or log a template
// anyway. '/api/workouts' above is the one prescription API.
app.use('/api/diet',              ...gate('programs'), require('./routes/diet'));
// '/api/biometric-attend' and '/api/webauthn' were mounted here: a second
// check-in path (fingerprint / GPS) writing the same attendance_logs rows as
// '/api/qr' above, plus the member fingerprint enrolment behind it. Check-in
// is QR only now. Note that '/api/auth/webauthn' — staff passkey LOGIN — is a
// different system and is still mounted above.

// MUST precede the generic '/api/integrations' mount below. integrations.js
// owns POST '/:id/disconnect' over a table of API keys, so without this line
// '/whatsapp/disconnect' would match it with id='whatsapp' — clearing an
// unrelated legacy row instead of running the gateway's own handler.
//
// Connectivity belongs to Communication now (settings/integrations is gone),
// so the WhatsApp pairing API follows the communication feature flag.
//
// gate() is auth + feature flag and says nothing about role (see its comment
// above); routes/whatsapp.js applies requireTrainer itself.
app.use('/api/integrations/whatsapp', ...gate('communication'), require('./routes/whatsapp'));
app.use('/api/integrations',      ...gate('integrations'), require('./routes/integrations'));
app.use('/api/campaigns',         ...gate('communication'), require('./routes/campaigns'));
app.use('/api/offers',            ...gate('communication'), require('./routes/offers'));
app.use('/api/feedback',          ...gate('communication'), require('./routes/feedback'));
app.use('/api/communication',     auth, requireTrainer, ...gate('communication'), require('./routes/communication'));
// Mounted before /api/ai so /api/ai/knowledge/* is matched here first,
// regardless of what routes/ai.js's own router does internally.
// The AI mounts additionally carry a token-quota guard. It runs AFTER the
// feature gate (a disabled feature should say "not enabled", not "over
// quota") and refuses only when an operator has switched enforcement on AND
// the studio is over its monthly allowance. Enforcement ships OFF, and the
// guard fails open if the check itself errors — a cost control must not be
// able to take the AI Suite down. See lib/aiQuota.js.
app.use('/api/ai/knowledge',      userApiLimiter, ...gate('ai_knowledge_base'), aiLimiter, requireAiQuota(), require('./routes/aiKnowledge'));
// Trainer Copilot context. Resolves identity, tenant, client scope and
// permissions and returns the typed context object; it runs no model, so it
// carries no quota guard. The studio gate still refuses a member or an
// unentitled studio before the resolver can run.
app.use('/api/ai/copilot',        ...studioGate('ai_suite'), userApiLimiter, require('./modules/copilot/copilot.routes'));
// Executable actions. Mounted BEFORE routes/ai so /api/ai/actions/* is not
// swallowed by anything there, and deliberately outside requireAiQuota():
// these endpoints run no model. Confirming a WhatsApp send must not fail
// because the studio is over its token allowance for the month.
//
// studioGate, not gate. routes/ai.js loads a client's whole record into the
// prompt — health conditions, injuries, medical notes, assessments — by a
// client_id taken from the request and checked only against the STUDIO
// (/chat, /workout/generate, /diet/generate, /progress/analyze,
// /fitness-testing/analyze). On gate() a member was the only caller that
// check did not stop: any client could have another client's health record
// summarised back to them. The member app calls none of these; a client's own
// data is /api/me. Every AI action is trainer-only in its registry as well.
// The consolidated Client Assistant. Mounted before the generic /api/ai router
// so the more specific path wins. Same gates as every other AI route: the
// studio must have the ai_suite feature, the caller must be a trainer, and the
// monthly allowance is checked before the handler can spend a token. The
// handler itself authorises the client BEFORE opening the SSE stream.
app.use('/api/ai/client-agent',   ...studioGate('ai_suite'), aiLimiter, requireAiQuota(), require('./routes/aiClientAgent'));
// The trainer's AI Ops Queue. Mounted BEFORE the generic /api/ai router so
// /api/ai/ops/* is matched here first. studioGate supplies auth, trainer role
// and the ai_suite feature; only POST /refresh (inside the router) spends a
// token, so only that route carries aiLimiter + requireAiQuota().
app.use('/api/ai/ops', userApiLimiter, ...studioGate('ai_suite'), require('./modules/ai-ops/ops.routes'));
app.use('/api/ai',               userApiLimiter, ...studioGate('ai_suite'), require('./modules/ai-actions/ai-actions.routes'));
app.use('/api/ai',               ...studioGate('ai_suite'), aiLimiter, requireAiQuota(), require('./routes/ai'));

// ────────────────────────
// PT OS — Personal Training Operating System
// ────────────────────────
// The back office, and gated as such at the MOUNT rather than per route.
//
// Every handler inside already calls auth(); the pair here runs first so the
// role check cannot be forgotten on a route added later — which is exactly how
// the gap this closes came about. Read routes here were `auth`-only, harmless
// only for as long as no account held the `member` role. Client logins end
// that, and an ungated GET /api/pt-os/clients hands a client the studio's
// whole client list. See requireTrainer in middleware/rbac.js.
//
// auth() running twice is cheap: the second call is a user-cache hit.
// A client's own data is served by /api/me, which scopes to the caller.
app.use('/api/pt-os',            auth, requireTrainer, require('./modules/pt-os/pt-os.routes'));
app.use('/api/pt-os',            auth, requireTrainer, require('./modules/pt-os/parq.routes'));
app.use('/api/pt-os',            auth, requireTrainer, require('./modules/pt-os/informed-consent.routes'));
app.use('/api/pt-os',            auth, requireTrainer, require('./modules/pt-os/workout-log.routes'));
// Trainer personal workout log: the trainer's own sessions, no client record.
app.use('/api/pt-os',            auth, requireTrainer, require('./modules/pt-os/my-workout-log.routes'));
// The intake journey and the Client Interview (migration 227).
app.use('/api/pt-os',            auth, requireTrainer, require('./modules/pt-os/client-journey.routes'));
// Workout generation: a reviewable draft, never a write.
app.use('/api/pt-os',            auth, requireTrainer, require('./modules/pt-os/workout-generator.routes'));
// Client self-booking, trainer side: weekly windows, time off, slot settings.
// The client side lives under /api/me below.
app.use('/api/pt-os',            auth, requireTrainer, require('./modules/pt-os/availability.routes'));
// Asynchronous form review: the trainer's queue and timestamped comments.
app.use('/api/pt-os',            auth, requireTrainer, require('./modules/form-checks/form-check.routes'));
// Post-session feedback: ratings, trainer analytics and low-rating review.
app.use('/api/pt-os',            auth, requireTrainer, require('./modules/session-feedback/feedback.routes').trainer);

// The client's own surfaces. Mirror image of the block above: requireClient
// refuses anyone who is not a `member` linked to a client record, and every
// query inside is scoped to req.user.pt_client_id — never to an id from the
// request.
app.use('/api/me',               auth, requireClient, require('./modules/progress/member-progress.routes'));
app.use('/api/me',               auth, requireClient, require('./modules/client-portal/client-portal.routes'));
// The client's own booking: free slots, book, reschedule, cancel. Identity is
// req.user.pt_client_id; no route takes a client or trainer id.
app.use('/api/me',               auth, requireClient, require('./modules/client-portal/client-booking.routes'));
// The client's own post-session feedback: requests and the one submission.
// No route takes a client id; identity is req.user.pt_client_id.
app.use('/api/me',               auth, requireClient, require('./modules/session-feedback/feedback.routes').member);
// Member AI. The member side of the AI suite: identity from the session, the
// studio's entitlement and allowance decided before any tool runs, and the
// same per-user and AI burst limits as the trainer surfaces.
app.use('/api/me/ai',
  auth, requireClient, requireFeature('ai_suite'),
  userApiLimiter, aiLimiter, requireAiQuota(),
  require('./modules/member-ai/member-ai.routes'));

// The studio's side of member ↔ studio messaging. The member's side is
// /api/me/messages above; this one takes a client id, so it is trainer-only and
// every id is checked against the caller's studio before use.
app.use('/api/messages',         auth, requireTrainer, require('./modules/client-messages/client-messages.routes'));

// Trainer-side control of client logins. Staff only, org-scoped.
app.use('/api/client-login',     auth, requireTrainer, require('./routes/client-login'));
// The trainer's side of remote screening: issue and send a one-time signing
// link. See routes/form-links.js.
app.use('/api/form-links',       auth, requireTrainer, require('./routes/form-links'));

// ────────────────────────
// BUSINESS FLOW ROUTES (v4 — Progress, Automation)
// ────────────────────────
//
// requireTrainer, for the same reason /api/pt-os carries it: both modules serve
// the studio's back office, and both were mounted on `auth` alone — which was
// survivable only while no account held the `member` role. Client activation
// creates those accounts by the hundred, and until this line existed a client
// with a valid token could call GET /api/progress/lifestyle-assessments and
// GET /api/automation/session-balance, which between them return health
// records and other clients' names and phone numbers.
//
// A client's own data is served by /api/me, which scopes to the caller.
//
// userApiLimiter as well: these two mounts had only the 2000-per-15-minutes
// global bucket, which is a generous ceiling for an endpoint that returns
// health records a page at a time.
app.use('/api/progress',   userApiLimiter, auth, requireTrainer, require('./modules/progress/progress-module5.routes'));
app.use('/api/progress',   userApiLimiter, auth, requireTrainer, require('./modules/progress/progress.routes'));
app.use('/api/automation', userApiLimiter, ...studioGate('communication'), require('./modules/automation/automation.routes'));

// ────────────────────────
// v3 MODULE ROUTES
// ────────────────────────
//
// /api/v1/pt-sessions and /api/v1/reports were removed along with
// modules/sessions and modules/reports. Both were unreachable from the client
// and duplicated live implementations (/api/pt-os/sessions and /api/reports),
// but the reason they had to go rather than be left alone is tenant isolation:
// neither carried any. `GET /api/v1/reports/revenue` was auth + admin/manager
// with `FROM payments p WHERE p.deleted_at IS NULL` and no organization filter,
// so any studio's admin could read every studio's revenue. routes/reports.js,
// which the client actually calls, scopes every query.
//
// They were harmless in practice only because they read the abandoned v3
// tables — members, payments and member_memberships were all empty, and none of
// the three even has an organization_id column to filter on. That is precisely
// what made them dangerous to keep: the day anyone populated those tables, five
// endpoints would have started serving cross-tenant data with no code change
// and nothing to notice it. They cannot be fixed in place without a schema
// change to tables holding no data, so deleting them is the honest option.
//
// /api/v1/members has now gone the same way, for the same reason and after the
// same check. It was kept because the client appeared to call two of its
// routes; both were dead — defined in the frontend's api barrel and invoked
// from nowhere. A read-only count against production returned 0 rows, 0
// organisations represented, 0 attributable rows, 0 duplicate member codes.
// See src/db/migrations/MEMBERS-TENANT-GAP.md for the audit and the decision.
//
// The members TABLE was left untouched by that removal and, later, moved to
// the archive schema by migration 244 with every row intact — dropping a table
// was never part of this.
//
// /api/v1/notifications stays — it backs the notification bell and has a live
// caller.
app.use('/api/v1/notifications',  require('./modules/notifications/notifications.routes'));
// Device registration for push. Auth is inside the router; the body carries a
// token and nothing else, and the tenant comes from the session.
app.use('/api/v1/devices',        require('./modules/devices/devices.routes'));

// ────────────────────────
// 404 + GLOBAL ERROR HANDLER
// ────────────────────────
app.use(notFound);
// Report unhandled route errors to Sentry (no-op unless SENTRY_DSN set) before
// the JSON error handler formats the response.
if (process.env.SENTRY_DSN) Sentry.setupExpressErrorHandler(app);
app.use(errorHandler);

// ────────────────────────
// START — run migrations first, then listen
// ────────────────────────
const { runMigrationsWithRetry } = require('./db/migrate');

// What is running, in one line, before anything else happens. `docker logs`
// then answers "which build is this" without a deploy-time note kept anywhere
// else — and the sha appears on every subsequent line through the logger's
// base fields.
logger.info(require('./lib/release').releaseLogLine(), 'release');

logger.info('Running database migrations…');
runMigrationsWithRetry()
  // async because the RLS posture check below is awaited before listen(): in
  // `strict` the process must not reach the point of accepting a request it
  // cannot prove it can isolate.
  .then(async function() {
    // Start polling the operator's AI model overrides. After migrations, so
    // the table is guaranteed to exist; before listen, so the first request
    // has a warm cache. It cannot fail the boot — an unreachable table just
    // leaves the cache empty, which means "use the environment variables",
    // which is what every deploy does anyway until an operator sets one.
    require('./lib/ai/settings').start();
    // Same pattern for the exclusive engine switch: poll so a switch made on
    // another instance reaches this one within one refresh interval, and the
    // first request starts with the persisted choice.
    require('./lib/ai/engineSettings').start();

    // ── Background workers (BullMQ, in-process) ───────────────────────────────
    // Single-process deployments run the queue workers inside the API process
    // instead of a second service: when Redis is configured, producer queues
    // enqueue email/whatsapp/AI/notification work and these workers drain them
    // on this same process. Set RUN_WORKERS=0 to keep workers in a separate
    // process (see the "worker" script in package.json). Without Redis
    // everything degrades to the pre-queue inline paths and this is a no-op,
    // so dev machines and test runs are unaffected.
    let workers = [];
    if (process.env.RUN_WORKERS !== '0') {
      const { startWorkers } = require('./workers');
      startWorkers()
        .then((ws) => { workers = ws; })
        .catch((err) => logger.warn({ err: err.message }, 'in-process workers failed to start — falling back to inline sends'));
    }

    // ── RLS posture, asked of the database rather than of the environment ──
    //
    // The boot guard higher up this file compares two connection STRINGS. That
    // cannot answer the only question that decides whether tenant isolation is
    // real: which role did this process actually authenticate as, and does it
    // bypass row-level security. Two different URLs can reach the same
    // privileged role, and on this platform they did — production serves
    // traffic as `postgres`, which owns every table and carries rolbypassrls,
    // so all 141 policies granted to app_tenant are inert while the per-query
    // BEGIN/set_config/COMMIT wrapper still runs on every tenant read.
    //
    // Awaited before listen() on purpose. In `strict` the process must not
    // reach the point of accepting a request it cannot isolate; in `on` the
    // result is cached so /api/health can report it without re-probing.
    {
      const { enforceRlsPostureAtBoot } = require('./db/rlsPreflight');
      const { setRlsPosture } = require('./lib/health');
      const dbPool = require('./db/pool');
      try {
        const posture = await enforceRlsPostureAtBoot({
          // The raw tenant pool, not the routed export: at boot there is no
          // request context, so `tenantPool.query` would route to the owner
          // connection and report `postgres` as the tenant role (F2).
          tenantPool: dbPool.tenantPoolForDiagnostics
            ? dbPool.tenantPoolForDiagnostics()
            : dbPool,
          ownerPool: dbPool.ownerPoolForDiagnostics ? dbPool.ownerPoolForDiagnostics() : null,
          logger,
        });
        setRlsPosture(posture);
      } catch (err) {
        // Never a boot failure on its own. A probe that throws is a finding
        // about the probe, and `strict` has already exited by this point if the
        // posture itself was wrong — see enforceRlsPostureAtBoot.
        logger.error({ err: err.message }, 'rls_preflight_threw');
        setRlsPosture({ posture: 'unknown', ok: true, enforced: false, findings: [
          { code: 'rls_preflight_threw', severity: 'error', detail: err.message },
        ] });
      }
    }

    const server = app.listen(PORT, '0.0.0.0', function() {
      logger.info({
        port: PORT,
        env: NODE_ENV,
        corsOrigins: allowedOrigins.length ? allowedOrigins : '(server-to-server only)',
      }, 'MY PT STUDIO API listening on port %d (%s)', PORT, NODE_ENV);
    });

    // ── Command Center: was this process started by an API restart? ───────
    //
    // The process that pressed "Restart API container" died before it could
    // see the result. If this boot is that result, record the verdict against
    // the request id the console is polling. Never blocks startup and never
    // throws — see modules/command-center/restart-verification.js.
    if (process.env.NODE_ENV !== 'test') {
      // Operator overrides for the host card are read synchronously from a
      // cache; prime it once so the first sample uses them, not the defaults.
      // A failure leaves the defaults in place and costs nothing.
      require('./modules/command-center/settings.service').prime();

      const restartVerification = require('./modules/command-center/restart-verification');
      const { platformHealth } = require('./modules/command-center/commands.service');
      restartVerification.verifyPendingApiRestarts({ health: () => platformHealth({ fresh: true }) })
        .catch((err) => logger.warn({ err: err.message }, 'command-center restart verification failed'));
    }

    // ── Command Center realtime stream (Phase 3) ──────────────────────────
    //
    // Attached to the http.Server, not to Express: an Upgrade is an event on
    // the server and never enters the middleware stack, so `auth` cannot see
    // it. The socket is authenticated by a single-use ticket minted over the
    // already-authenticated HTTPS channel instead — the browser addresses
    // api.myptstudio.com directly here (the frontend's Next.js rewrite cannot
    // carry an Upgrade) and the session cookie belongs to myptstudio.com.
    // See modules/command-center/tickets.js for the alternatives and why.
    //
    // Nothing degrades when this is off: the console falls back to polling the
    // same snapshot endpoint, which is what it did before Phase 3.
    // Disable with COMMAND_CENTER_STREAM=off.
    let commandCenterStream = null;
    if (process.env.COMMAND_CENTER_STREAM !== 'off') {
      commandCenterStream = require('./modules/command-center/stream');
      commandCenterStream.attach(server, { allowedOrigins });
    }

    // Keepalive — a leftover from a sleep-on-idle host, INERT on this VPS.
    //
    // The containers run under `restart: unless-stopped` and nothing spins them
    // down, so there is nothing to keep awake. It stays because a future
    // deployment might sleep again and because ripping out a working feature is
    // not a cleanup; it is disabled simply by leaving KEEPALIVE_URL unset,
    // which is the state on this box.
    //
    // The message below used to say the service "will sleep after 15 minutes
    // idle" whenever the variable was absent. On a VPS that is false, and it is
    // exactly the kind of line that sends someone chasing a problem that does
    // not exist — so it now states what is true and leaves the judgement open.
    if (isProd) {
      const { resolveKeepalive, isWithinActiveHours } = require('./lib/keepalive');
      const PING_INTERVAL_MS = 14 * 60 * 1000;
      const ka = resolveKeepalive(process.env);

      if (!ka.url) {
        logger.info(
          'Keepalive not configured (no KEEPALIVE_URL). Expected on a VPS, where the '
          + 'containers do not sleep; only set this if the app is ever moved to a host '
          + 'that spins down when idle.'
        );
      } else {
        setInterval(() => {
          if (!isWithinActiveHours(new Date(), ka)) return;
          fetch(ka.url).catch(() => {});
        }, PING_INTERVAL_MS).unref();
        logger.info(
          { url: ka.url, activeHours: `${ka.startHour}:00–${ka.endHour}:00 ${ka.timeZone}`, interval: '14min' },
          'Uptime keepalive enabled'
        );
      }
    }

    // AI knowledge-base embedding warmup: the local embedding model
    // (@xenova/transformers) downloads its weights from Hugging Face on
    // first use, which is slow and — in network-restricted environments —
    // can fail outright. Doing that after server listen rather than during
    // boot avoids blocking startup on a slow/model download. Non-fatal either
    // way: a failure here just means documents will show status='failed'
    // until it's fixed.
    if (process.env.AI_EMBEDDING_WARMUP !== 'off') {
      // Defer warmup until after server starts listening to avoid boot delay
      setImmediate(() => {
        require('./lib/ai/embeddings').embedText('warmup').then(
          () => logger.info('AI embedding model ready'),
          (err) => logger.warn({ err: err.message }, 'AI embedding model warmup failed — document indexing will error until this is resolved')
        );
      });
    }

    // Subscription sweep: freeze lapsed trials/subscriptions + send 7/3/1/expiry
    // reminders. Idempotent + de-duplicated, so a simple interval is safe (and
    // freezing is also enforced lazily on every request, independent of this).
    // Disable with SUBSCRIPTION_SWEEP=off.
    if (process.env.SUBSCRIPTION_SWEEP !== 'off') {
      const { runSubscriptionSweep } = require('./workers/subscription.worker');
      setTimeout(() => { runSubscriptionSweep(); }, 60 * 1000).unref();
      setInterval(() => { runSubscriptionSweep(); }, 6 * 60 * 60 * 1000).unref();
      logger.info({ interval: '6h' }, 'Subscription sweep scheduled');
    }

    // Scheduled platform announcements. Each send is guarded by its own row
    // lock and status check (lib/announcements.js), so an overlapping tick
    // cannot deliver twice — which is what makes a plain interval safe here.
    // The minute-level granularity matches the UI, which schedules to the
    // minute. Disable with ANNOUNCEMENT_DISPATCH=off.
    if (process.env.ANNOUNCEMENT_DISPATCH !== 'off') {
      const { dispatchDue } = require('./lib/announcements');
      const poolRef = require('./db/pool');
      const tick = () => dispatchDue(poolRef)
        .then((n) => { if (n) logger.info({ sent: n }, 'Scheduled announcements dispatched'); })
        .catch((err) => logger.warn({ err: err.message }, 'Announcement dispatch failed'));
      setTimeout(tick, 45 * 1000).unref();
      setInterval(tick, 60 * 1000).unref();
      logger.info({ interval: '60s' }, 'Announcement dispatcher scheduled');
    }

    // UPI order expiry: close orders nobody ever paid so they stop occupying
    // the one-open-order-per-plan slot and cluttering the member's history.
    // Only touches CREATED/PAYMENT_PENDING — an order awaiting the studio's
    // verification is never expired out from under the admin.
    // Disable with UPI_EXPIRY_SWEEP=off.
    if (process.env.UPI_EXPIRY_SWEEP !== 'off') {
      const { expireStaleOrders } = require('./lib/upiPayments');
      const { expireStaleRequests } = require('./lib/subscriptionCheckout');
      const sweep = () => Promise.all([
        expireStaleOrders()
          .then((n) => { if (n) logger.info({ expired: n }, 'UPI member orders expired'); }),
        expireStaleRequests()
          .then((n) => { if (n) logger.info({ expired: n }, 'Subscription checkouts expired'); }),
      ]).catch((err) => logger.warn({ err: err.message }, 'UPI expiry sweep failed'));
      setTimeout(sweep, 90 * 1000).unref();
      setInterval(sweep, 15 * 60 * 1000).unref();
      logger.info({ interval: '15min' }, 'UPI expiry sweeps scheduled');
    }

    // Trainer-logged sessions left open after the day they happened: a log
    // with sets marked done is completed, so programme progress and adherence
    // count the workout; an empty one is marked abandoned, so no total counts
    // it. Idempotent, so a plain interval is safe. Disable with
    // WORKOUT_SESSION_SWEEP=off.
    if (process.env.WORKOUT_SESSION_SWEEP !== 'off') {
      const { closeStaleSessions, abandonEmptyStaleSessions } = require('./modules/pt-os/workout-log.service');
      // Completed first, so a log with sets done is never marked abandoned.
      const sweep = () => closeStaleSessions()
        .then((n) => { if (n) logger.info({ closed: n }, 'Stale workout sessions completed'); })
        .then(() => abandonEmptyStaleSessions())
        .then((n) => { if (n) logger.info({ abandoned: n }, 'Empty stale workout sessions abandoned'); })
        .catch((err) => logger.warn({ err: err.message }, 'Workout session sweep failed'));
      setTimeout(sweep, 2 * 60 * 1000).unref();
      setInterval(sweep, 60 * 60 * 1000).unref();
      logger.info({ interval: '1h' }, 'Workout session sweep scheduled');
    }

    // Command Center log persistence (D4). The ring buffer needs no scheduling
    // — it is filled synchronously by the logger — but the critical lines it
    // queues are written in batches, and the table needs a retention sweep or
    // it grows forever.
    //
    // Deliberately NOT wrapped in a logger call on failure: logCapture writes
    // its own errors straight to stderr, because logging a failure to persist
    // logs is how that feature turns into an infinite loop.
    // Disable with LOG_CAPTURE=off (which also disables the capture itself).
    if (process.env.LOG_CAPTURE !== 'off') {
      const logCapture = require('./modules/command-center/logCapture');
      // 5s: long enough to batch a burst into one statement, short enough that
      // a crash loses only a few seconds of error lines — and they are still on
      // stdout regardless, which Docker has already collected.
      setInterval(() => { logCapture.flush(); }, 5 * 1000).unref();
      // Retention. Hourly rather than daily so the delete is always small.
      setInterval(() => { logCapture.prune(); }, 60 * 60 * 1000).unref();
      logger.info(
        { flush: '5s', retention_days: Number(process.env.LOG_RETENTION_DAYS) || 30 },
        'Command Center log capture active',
      );
    }

    // Refresh token retention.
    //
    // Deliberately OUTSIDE the LOG_CAPTURE guard above: this has nothing to do
    // with the Command Centre, and turning off log capture must not silently
    // stop pruning the auth table. Hourly for the same reason — the first
    // sweep on a database that has never been pruned drains a backlog in
    // bounded batches rather than one large statement.
    {
      const refreshTokens = require('./lib/refreshTokenRetention');
      const sweep = () => { refreshTokens.prune(); };
      setInterval(sweep, 60 * 60 * 1000).unref();
      // Once at boot too: a container that restarts more often than hourly
      // would otherwise never reach the first interval tick.
      sweep();
      logger.info(
        { retention_days: Number(process.env.REFRESH_TOKEN_RETENTION_DAYS)
            || refreshTokens.DEFAULT_RETENTION_DAYS },
        'Refresh token retention active',
      );
    }

    // AI conversation retention.
    //
    // ai_conversations held client injuries, PAR-Q answers and payment figures
    // with nothing ever deleting a row. Same hourly cadence and bounded-batch
    // reasoning as the sweep above.
    {
      const aiRetention = require('./lib/ai/retention');
      const sweep = () => { aiRetention.prune(); };
      setInterval(sweep, 60 * 60 * 1000).unref();
      sweep();
      logger.info(
        { retention_days: Number(process.env.AI_CONVERSATION_RETENTION_DAYS)
            || aiRetention.DEFAULT_RETENTION_DAYS },
        'AI conversation retention active',
      );
    }

    // WhatsApp webhook ledger retention.
    //
    // Every verified gateway event is claimed in whatsapp_webhook_events so a
    // redelivery is answered "duplicate". The gateway's outbox retries for
    // minutes, but nothing deleted the claims, so the ledger grew forever.
    // Same hourly cadence and bounded batches as the sweeps above.
    {
      const webhookRetention = require('./lib/whatsappWebhookRetention');
      const sweep = () => { webhookRetention.prune(); };
      setInterval(sweep, 60 * 60 * 1000).unref();
      sweep();
      logger.info(
        { retention_days: Number(process.env.WA_WEBHOOK_EVENT_RETENTION_DAYS)
            || webhookRetention.DEFAULT_RETENTION_DAYS },
        'WhatsApp webhook retention active',
      );
    }

    // Command Center alerting. Without this the Alert Center only notices a
    // problem while somebody has the console open, which is the opposite of
    // what alerting is for — the point is being told when you are NOT looking.
    //
    // Runs in the API process rather than the worker on purpose: the runtime
    // and http collectors measure THIS process (event-loop lag, heap, the
    // request-timing ring), and the worker can see none of it.
    //
    // A plain interval is safe for the same reason it is safe for the
    // announcement dispatcher above: the writes are idempotent. Overlapping
    // ticks cannot double-open an alert, because migration 150 puts a partial
    // unique index on (fingerprint) WHERE status <> 'resolved'.
    // Disable with ALERT_EVALUATION=off.
    if (process.env.ALERT_EVALUATION !== 'off') {
      const alerts = require('./modules/command-center/alerts.service');
      const alertTick = () => alerts.evaluate()
        .then((r) => {
          if (r.opened.length || r.escalated.length || r.resolved.length) {
            logger.info({
              opened: r.opened.map((a) => a.source),
              escalated: r.escalated.map((a) => a.source),
              resolved: r.resolved.map((a) => a.source),
            }, 'Alert evaluation changed state');
          }
        })
        // evaluate() already swallows per-card failures; this is the belt for
        // anything outside them, so a bad tick never becomes an unhandled
        // rejection once a minute for the life of the process.
        .catch((err) => logger.warn({ err: err.message }, 'Alert evaluation failed'));
      // First pass only once boot has settled. Evaluating while the pool is
      // still warming would open a database alert about our own cold start.
      setTimeout(alertTick, 120 * 1000).unref();
      setInterval(alertTick, 60 * 1000).unref();
      logger.info({ interval: '60s' }, 'Command Center alert evaluation scheduled');
    }

    // Persisted card status, so the console's history survives a restart. Runs
    // in the API process for the same reason alert evaluation does: the runtime
    // card measures THIS process. The first sample waits for boot to settle so
    // a cold pool is not recorded as a platform outage.
    // Disable with CC_METRIC_SAMPLING=off.
    if (process.env.CC_METRIC_SAMPLING !== 'off') {
      const availability = require('./modules/command-center/availability.service');
      const sampleTick = () => availability.sample()
        .catch((err) => logger.warn({ err: err.message }, 'Command Center status sample failed'));
      setTimeout(sampleTick, 90 * 1000).unref();
      setInterval(sampleTick, availability.SAMPLE_INTERVAL_MS).unref();
      logger.info(
        { interval_ms: availability.SAMPLE_INTERVAL_MS, retention_days: availability.RETENTION_DAYS },
        'Command Center status sampling scheduled',
      );
    }

    const pool = require('./db/pool');
    function shutdown(sig) {
      return function() {
        logger.info({ signal: sig }, 'Received signal — shutting down');

        // Before server.close(), not inside its callback. `close()` stops
        // accepting new connections and then waits for the open ones to end —
        // and a WebSocket never ends on its own. Left running, every deploy
        // would sit out the full 10s force-exit below for as long as one
        // operator had the console open.
        if (commandCenterStream) commandCenterStream.close(server);

        server.close(async function() {
          try {
            require('./lib/ai/settings').stop();
            require('./lib/ai/engineSettings').stop();
            // Stops the managed OpenCode runtime (if started) and removes its
            // isolated temp workspace before the pool closes.
            await require('./lib/ai/engines').stop();
            if (workers.length) {
              const { stopWorkers } = require('./workers');
              await stopWorkers();
            }
            const queueLib = require('./jobs/queue');
            await queueLib.closeAll();
            const redisLib = require('./lib/redis');
            await redisLib.close();
          } catch (err) {
            logger.warn({ err: err.message }, 'shutdown cleanup error');
          }
          pool.end(function() { process.exit(0); });
        });
        setTimeout(function() { process.exit(1); }, 10_000).unref();
      };
    }
    process.on('SIGTERM', shutdown('SIGTERM'));
    process.on('SIGINT',  shutdown('SIGINT'));
  })
  .catch(function(err) {
    // Covers migrations AND the rest of boot, since the handler above is async.
    // Both are fatal for the same reason: a process that got partway through
    // boot and kept listening is the state nobody can diagnose later.
    logger.fatal({ err: err.message }, 'Startup failed');
    process.exit(1);
  });

process.on('unhandledRejection', (reason) => {
  // `{ err }`, not `{ reason }`.
  //
  // pino serializes by KEY, and lib/logger.js registers a serializer for `err`
  // and none for `reason`. An Error's `message` and `stack` are non-enumerable,
  // so JSON.stringify of one is `{}` — which is exactly what every unhandled
  // rejection this process has ever had was recorded as:
  //
  //     {"level":50,"reason":{},"msg":"unhandledRejection"}
  //
  // No message, no stack, no idea. The sibling handler below already gets this
  // right, which is why one of the two has usable output and the other does
  // not. Measured against this repo's own pino, not assumed.
  //
  // A non-Error rejection (`Promise.reject('nope')`) still logs fine: the
  // stdSerializers err serializer passes a non-Error through unchanged.
  logger.error({ err: reason }, 'unhandledRejection');
});
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'uncaughtException — exiting');
  process.exit(1);
});

module.exports = app;
