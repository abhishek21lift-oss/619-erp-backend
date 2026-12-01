const { z } = require('zod');

const passwordSchema = z.string().min(8, 'Password must be at least 8 characters').max(128);
const emailSchema = z.string().email('Invalid email').max(255).transform(function(v) { return v.toLowerCase().trim(); });
const authSchemas = {
  login: {
    body: z.object({
      email: emailSchema,
      password: z.string().min(1, 'Password is required'),
      // Optional second factor — required at login for platform super admins
      // who have 2FA enabled (enforced in the login handler, not here).
      //
      // Either a 6-digit TOTP, or a one-time recovery code. This used to
      // accept /^\d{6}$/ only, which meant a recovery code was rejected here
      // as malformed before the handler could ever redeem it — the codes were
      // unusable by construction, however they were stored. Recovery codes
      // are ten Crockford-base32 characters and are conventionally displayed
      // with a hyphen (H4K2M-9PQR7); spaces and case are tolerated because
      // this is typed off paper by someone who has just lost their phone.
      // The handler normalises before comparing — see lib/mfaRecoveryCodes.js.
      mfa_code: z.string().trim()
        .regex(
          /^(\d{6}|[0-9A-Za-z\s-]{10,14})$/,
          'Enter the 6-digit code from your authenticator, or a recovery code'
        )
        .optional(),
      // Which door the person came through: the staff sign-in, the member one,
      // or the Command Center. Enforced in the login handler, AFTER the
      // password check — see routes/auth.js for why the order matters.
      //
      // Optional and defaulting to the trainer (studio) door so existing
      // callers (the mobile app on /api/v1/auth/login, any saved bookmark)
      // keep working exactly as before. 'staff' is the wire name that door
      // had before the Trainer → Members model; installed Android builds
      // still send it, so it is accepted here and normalised to 'trainer'.
      // It names a door, not a role, and grants nothing.
      //
      // 'platform' was missing here when the Command Center's door shipped.
      // The handler understood it, the frontend sent it, the TypeScript type
      // allowed it — and this schema rejected the request with a bare
      // "Invalid request" before any of that ran, so the new sign-in page was
      // unusable from the moment it deployed. Every test that covered the
      // platform door asserted on the handler's SOURCE rather than posting a
      // request through this middleware, so all of them passed.
      //
      // Anything added to this enum must be handled in routes/auth.js, and
      // anything handled there must appear here. auth.portal.test.js now posts
      // a real login for each value to keep the two in step.
      portal: z.enum(['trainer', 'staff', 'member', 'platform', 'unified'])
        .transform((p) => (p === 'staff' ? 'trainer' : p))
        .optional(),
    }),
  },
  changePassword: {
    body: z.object({
      currentPassword: z.string().min(1, 'Current password is required'),
      newPassword: passwordSchema,
    }),
  },
};

const paymentSchemas = {
  create: {
    body: z.object({
      client_id: z.string().min(1, 'client_id is required'),
      amount: z.number().positive('Amount must be positive'),
      method: z.string().max(50).optional(),
      date: z.string().optional(),
      payment_mode: z.string().max(50).optional(),
      notes: z.string().max(500).optional().nullable(),
      plan_id: z.string().optional().nullable(),
      trainer_id: z.string().optional().nullable(),
      // A retry of the same payment sends the same key; see 250 and
      // lib/ptPayments. Optional so existing clients keep working.
      idempotency_key: z.string().trim().min(1).max(100).optional(),
    }),
  },
};

module.exports = {
  authSchemas,
  paymentSchemas,
  z,
};
