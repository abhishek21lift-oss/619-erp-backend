'use strict';
// Every tenant-facing activity_log write must stamp organization_id.
//
// activity_log is tenant_isolation under RLS. An INSERT without the column is
// either rejected — rolling back the surrounding transaction, which is how
// client-login Resend answered 500 — or lands with NULL and never appears in a
// studio's audit view. The platform/super-admin inserts are absent on purpose:
// those routes run platform-wide on the owner connection.

const fs = require('fs');
const path = require('path');

const FILES = [
  'src/routes/client-login.js',
  'src/routes/client-activation.js',
  'src/routes/invitations.js',
  'src/routes/auth-device.js',
  'src/routes/auth-webauthn.js',
  'src/lib/activityLog.js',
];

describe('tenant-facing activity_log writes', () => {
  for (const rel of FILES) {
    it(`${rel} stamps organization_id`, () => {
      const src = fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');
      const inserts = [...src.matchAll(/INSERT INTO activity_log([\s\S]*?)`/g)].map((m) => m[1]);
      expect(inserts.length).toBeGreaterThan(0);
      for (const body of inserts) expect(body).toMatch(/\borganization_id\b/);
    });
  }
});
