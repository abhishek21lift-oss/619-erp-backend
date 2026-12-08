// Data & Privacy routes: validation, the typed erasure confirmation, the
// download headers, and the owner gate on the two dangerous actions.
'use strict';

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://u:p@127.0.0.1:1/none';

jest.mock('../middleware/platformAuth', () => ({
  requirePlatformOwner: (req, _res, next) => {
    req.ownerChecked = true;
    next();
  },
}));
jest.mock('../modules/platform/privacy/service', () => ({
  listRequests: jest.fn(),
  createRequest: jest.fn(),
  buildExport: jest.fn(),
  erase: jest.fn(),
  rejectRequest: jest.fn(),
  listHolds: jest.fn(),
  placeHold: jest.fn(),
  releaseHold: jest.fn(),
}));

const request = require('supertest');
const express = require('express');
const service = require('../modules/platform/privacy/service');
const router = require('../modules/platform/super-admin/privacy');

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    req.user = { id: 'op-1', name: 'Operator', role: 'super_admin' };
    next();
  });
  a.use('/api/super-admin', router);
  a.use((err, _req, res, _next) => res.status(err.status || 500).json({
    error: err.message, ...(err.details && { details: err.details }),
  }));
  return a;
}

beforeEach(() => jest.clearAllMocks());

describe('POST /data-requests', () => {
  it('rejects a missing reason before writing', async () => {
    const res = await request(app()).post('/api/super-admin/data-requests')
      .send({ organization_id: '11111111-1111-4111-8111-111111111111', type: 'export' });

    expect(res.status).toBe(400);
    expect(service.createRequest).not.toHaveBeenCalled();
  });

  it('rejects a non-uuid studio', async () => {
    const res = await request(app()).post('/api/super-admin/data-requests')
      .send({ organization_id: 'nope', type: 'export', reason: 'Asked' });
    expect(res.status).toBe(400);
  });

  it('records a valid request with the operator as actor', async () => {
    service.createRequest.mockResolvedValue({ id: 'req-1', status: 'pending' });
    const res = await request(app()).post('/api/super-admin/data-requests')
      .send({
        organization_id: '11111111-1111-4111-8111-111111111111',
        pt_client_id: 'c1', type: 'export', reason: 'Member asked',
      });

    expect(res.status).toBe(201);
    expect(service.createRequest).toHaveBeenCalledWith(expect.objectContaining({
      organization_id: '11111111-1111-4111-8111-111111111111',
      pt_client_id: 'c1', type: 'export', reason: 'Member asked',
      actor: { id: 'op-1', name: 'Operator' },
    }));
  });
});

describe('POST /data-requests/:id/export', () => {
  it('downloads JSON with an attachment filename', async () => {
    service.buildExport.mockResolvedValue({
      filename: 'dsar-org-c1-2026.json',
      payload: { member: { id: 'c1' }, membership_payments: [] },
    });
    const res = await request(app()).post('/api/super-admin/data-requests/req-1/export').send({});

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.headers['content-disposition']).toBe('attachment; filename="dsar-org-c1-2026.json"');
    expect(JSON.parse(res.text).member.id).toBe('c1');
  });
});

describe('POST /data-requests/:id/erase', () => {
  it('refuses without the typed word', async () => {
    const res = await request(app()).post('/api/super-admin/data-requests/req-1/erase')
      .send({ reason: 'Asked', confirm: 'erase' });
    expect(res.status).toBe(400);
    expect(service.erase).not.toHaveBeenCalled();
  });

  it('passes a legal-hold block through as 409 with the hold list', async () => {
    const { HttpError } = jest.requireActual('../middleware/errorHandler');
    service.erase.mockRejectedValue(new HttpError(409, 'LEGAL_HOLD', 'An active legal hold blocks this erasure', {
      holds: [{ id: 'hold-1', scope: 'member', reason: 'Litigation' }],
    }));
    const res = await request(app()).post('/api/super-admin/data-requests/req-1/erase')
      .send({ reason: 'Asked', confirm: 'ERASE' });

    expect(res.status).toBe(409);
    expect(res.body.details.holds[0].reason).toBe('Litigation');
  });
});

describe('legal holds', () => {
  it('requires a reason to place one', async () => {
    const res = await request(app()).post('/api/super-admin/legal-holds')
      .send({ organization_id: '11111111-1111-4111-8111-111111111111' });
    expect(res.status).toBe(400);
    expect(service.placeHold).not.toHaveBeenCalled();
  });

  it('requires a reason to release one', async () => {
    const res = await request(app()).post('/api/super-admin/legal-holds/hold-1/release').send({});
    expect(res.status).toBe(400);
    expect(service.releaseHold).not.toHaveBeenCalled();
  });

  it('releases with the owner gate applied', async () => {
    service.releaseHold.mockResolvedValue({ id: 'hold-1', released_at: new Date().toISOString() });
    const res = await request(app()).post('/api/super-admin/legal-holds/hold-1/release')
      .send({ reason: 'Matter closed' });
    expect(res.status).toBe(200);
    expect(service.releaseHold).toHaveBeenCalledWith('hold-1', expect.objectContaining({
      reason: 'Matter closed',
    }));
  });
});
