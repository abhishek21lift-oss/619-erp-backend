// The quota guard runs before any bytes are written. A rejected write must
// leave no file behind, and saveFileFromPath must not consume its temp source.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');

jest.mock('../lib/storageLedger', () => ({ record: jest.fn(), recordDelete: jest.fn() }));
jest.mock('../lib/storageQuota', () => {
  const actual = jest.requireActual('../lib/storageQuota');
  return { ...actual, assertCanWrite: jest.fn() };
});

const fileStorage = require('../lib/fileStorage');
const storageQuota = require('../lib/storageQuota');

const UPLOADS_ROOT = path.join(__dirname, '..', '..', 'uploads');

describe('file storage quota guard', () => {
  const category = `quota-${randomUUID()}`;

  beforeEach(() => {
    // Force the disk branch; a developer machine with R2 env would otherwise
    // try to reach Cloudflare.
    delete process.env.R2_ACCOUNT_ID;
    delete process.env.R2_ACCESS_KEY_ID;
    delete process.env.R2_SECRET_ACCESS_KEY;
    storageQuota.assertCanWrite.mockReset();
  });

  afterEach(() => {
    fs.rmSync(path.join(UPLOADS_ROOT, category), { recursive: true, force: true });
  });

  it('does not write the file when the guard rejects', async () => {
    storageQuota.assertCanWrite.mockRejectedValue(new storageQuota.StorageQuotaError(10, 10));
    await expect(fileStorage.saveFile(
      category, 'x.pdf', Buffer.from('abc'), 'application/pdf', { organizationId: 'org-1' },
    )).rejects.toMatchObject({ status: 413, code: 'STORAGE_LIMIT_REACHED' });
    expect(fs.existsSync(path.join(UPLOADS_ROOT, category, 'x.pdf'))).toBe(false);
  });

  it('passes the studio, key and byte count to the guard', async () => {
    storageQuota.assertCanWrite.mockResolvedValue(undefined);
    await fileStorage.saveFile(
      category, 'y.pdf', Buffer.from('abcd'), 'application/pdf', { organizationId: 'org-1' },
    );
    expect(storageQuota.assertCanWrite).toHaveBeenCalledWith({
      organizationId: 'org-1', key: `${category}/y.pdf`, bytes: 4,
    });
  });

  it('guards saveFileFromPath before moving the file', async () => {
    storageQuota.assertCanWrite.mockRejectedValue(new storageQuota.StorageQuotaError(10, 10));
    const source = path.join(os.tmpdir(), `quota-${randomUUID()}.mp4`);
    fs.writeFileSync(source, 'abc');
    await expect(fileStorage.saveFileFromPath(
      category, 'z.mp4', source, 'video/mp4', { organizationId: 'org-1' },
    )).rejects.toMatchObject({ status: 413 });
    expect(fs.existsSync(source)).toBe(true);
    fs.rmSync(source, { force: true });
  });

  it('skips the guard for platform writes with no studio', async () => {
    storageQuota.assertCanWrite.mockResolvedValue(undefined);
    await fileStorage.saveFile(category, 'k.pdf', Buffer.from('abc'), 'application/pdf', {});
    expect(storageQuota.assertCanWrite).toHaveBeenCalledWith({
      organizationId: undefined, key: `${category}/k.pdf`, bytes: 3,
    });
  });
});
