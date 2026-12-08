'use strict';
// Data & Privacy — platform-only DSAR and legal-hold API.
//
// Route paths are root-relative because this router is mounted inside
// super-admin.routes.js, which already applies auth -> requireSuperAdmin ->
// requireSuperAdminMfa. Erasure and hold release additionally require the
// platform-owner grant: the two actions a support operator must not be able
// to complete alone by accident.

const router = require('express').Router();
const { requirePlatformOwner } = require('../../../middleware/platformAuth');
const service = require('../privacy/service');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function badRequest(res, message) {
  return res.status(400).json({ error: message });
}

function actor(req) {
  return { id: req.user?.id ?? null, name: req.user?.name ?? null };
}

// GET /data-requests?organization_id=&status=&limit=
router.get('/data-requests', async (req, res, next) => {
  try {
    const organization_id = req.query.organization_id || null;
    if (organization_id && !UUID_RE.test(organization_id)) return badRequest(res, 'organization_id must be a UUID');
    const data = await service.listRequests({
      organization_id,
      status: req.query.status || null,
      limit: req.query.limit,
    });
    res.json({ data });
  } catch (err) { next(err); }
});

// POST /data-requests — record the ask; nothing is exported or erased yet.
router.post('/data-requests', async (req, res, next) => {
  // Audit: service.createRequest writes activity_log (privacy.request_created).
  try {
    const { organization_id, pt_client_id = null, type, reason } = req.body ?? {};
    if (!organization_id || !UUID_RE.test(organization_id)) return badRequest(res, 'organization_id must be a UUID');
    if (!['export', 'erasure'].includes(type)) return badRequest(res, 'type must be export or erasure');
    if (!reason || !String(reason).trim()) return badRequest(res, 'reason is required');
    const data = await service.createRequest({
      organization_id, pt_client_id, type, reason, actor: actor(req),
    });
    res.status(201).json({ data });
  } catch (err) { next(err); }
});

// POST /data-requests/:id/export — builds and downloads the JSON bundle.
router.post('/data-requests/:id/export', async (req, res, next) => {
  // Audit: service.buildExport writes activity_log (privacy.export_generated).
  try {
    const { filename, payload } = await service.buildExport(req.params.id, { actor: actor(req) });
    res.set('Content-Type', 'application/json; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${filename.replace(/"/g, '')}"`);
    res.send(JSON.stringify(payload, null, 2));
  } catch (err) { next(err); }
});

// POST /data-requests/:id/erase — typed confirmation, owner grant, hold check.
router.post('/data-requests/:id/erase', requirePlatformOwner, async (req, res, next) => {
  // Audit: service.erase writes activity_log (privacy.erasure_completed).
  try {
    if (req.body?.confirm !== 'ERASE') {
      return badRequest(res, 'Type ERASE to confirm the erasure');
    }
    if (!req.body?.reason || !String(req.body.reason).trim()) return badRequest(res, 'reason is required');
    const data = await service.erase(req.params.id, {
      actor: actor(req), reason: req.body.reason,
    });
    res.json({ data });
  } catch (err) { next(err); }
});

// POST /data-requests/:id/reject — close the ask without acting on it.
router.post('/data-requests/:id/reject', async (req, res, next) => {
  // Audit: service.rejectRequest writes activity_log (privacy.request_rejected).
  try {
    if (!req.body?.reason || !String(req.body.reason).trim()) return badRequest(res, 'reason is required');
    const data = await service.rejectRequest(req.params.id, {
      reason: req.body.reason, actor: actor(req),
    });
    res.json({ data });
  } catch (err) { next(err); }
});

// GET /legal-holds?organization_id=&active=true
router.get('/legal-holds', async (req, res, next) => {
  try {
    const organization_id = req.query.organization_id || null;
    if (organization_id && !UUID_RE.test(organization_id)) return badRequest(res, 'organization_id must be a UUID');
    const data = await service.listHolds({
      organization_id,
      active: req.query.active === 'true',
      limit: req.query.limit,
    });
    res.json({ data });
  } catch (err) { next(err); }
});

// POST /legal-holds — reason required; one active hold per scope.
router.post('/legal-holds', async (req, res, next) => {
  // Audit: service.placeHold writes activity_log (privacy.legal_hold_placed).
  try {
    const { organization_id, pt_client_id = null, reason } = req.body ?? {};
    if (!organization_id || !UUID_RE.test(organization_id)) return badRequest(res, 'organization_id must be a UUID');
    if (!reason || !String(reason).trim()) return badRequest(res, 'reason is required');
    const data = await service.placeHold({
      organization_id, pt_client_id, reason, actor: actor(req),
    });
    res.status(201).json({ data });
  } catch (err) { next(err); }
});

// POST /legal-holds/:id/release — owner grant, reason required.
router.post('/legal-holds/:id/release', requirePlatformOwner, async (req, res, next) => {
  // Audit: service.releaseHold writes activity_log (privacy.legal_hold_released).
  try {
    if (!req.body?.reason || !String(req.body.reason).trim()) return badRequest(res, 'reason is required');
    const data = await service.releaseHold(req.params.id, {
      reason: req.body.reason, actor: actor(req),
    });
    res.json({ data });
  } catch (err) { next(err); }
});

module.exports = router;
