import { Router, Response } from 'express';
import { getTenantDb } from '../tenant';
import { AuthenticatedRequest } from '../middleware/auth';
import { writeAudit, genCode, handleRouteError } from './svkkHelpers';

export const shgRouter = Router();

// GET /api/v1/shg/groups — list SHG groups
shgRouter.get('/groups', async (_req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(_req);
  try {
    const groups = await db.shgGroup.findMany({ orderBy: { createdAt: 'desc' } });
    return res.json({ success: true, count: groups.length, data: groups });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not list SHG groups.');
  }
});

// POST /api/v1/shg/groups — create a group. memberCount is server-derived (starts at 0), never trusted from the client.
shgRouter.post('/groups', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const { code, name, village, leaderName = '' } = req.body;
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ success: false, message: 'name is required.' });
    }
    if (!village || typeof village !== 'string' || !village.trim()) {
      return res.status(400).json({ success: false, message: 'village is required.' });
    }
    const assignedCode = code && typeof code === 'string' && code.trim() ? code.trim() : genCode('SHG');
    const created = await db.$transaction(async (tx) => {
      const row = await tx.shgGroup.create({
        data: { tenantId, code: assignedCode, name: name.trim(), village: village.trim(), leaderName, memberCount: 0 },
      });
      await writeAudit(tx, req, {
        module: 'SHG Groups',
        action: 'SHG_GROUP_CREATED',
        recordId: assignedCode,
        description: `Created SHG group "${name.trim()}" (${assignedCode}) in ${village.trim()}.`,
      });
      return row;
    });
    return res.status(201).json({ success: true, data: created });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not create SHG group.');
  }
});

// GET /api/v1/shg/groups/:id — 404 if missing
shgRouter.get('/groups/:id', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const group = await db.shgGroup.findFirst({
      where: { OR: [{ id: req.params.id }, { code: req.params.id }] },
    });
    if (!group) return res.status(404).json({ success: false, message: 'SHG group not found.' });
    return res.json({ success: true, data: group });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not load SHG group.');
  }
});

// PUT /api/v1/shg/groups/:id
shgRouter.put('/groups/:id', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const { name, village, leaderName } = req.body;
    const existing = await db.shgGroup.findFirst({
      where: { OR: [{ id: req.params.id }, { code: req.params.id }] },
    });
    if (!existing) return res.status(404).json({ success: false, message: 'SHG group not found.' });
    const updated = await db.$transaction(async (tx) => {
      const row = await tx.shgGroup.update({
        where: { id: existing.id },
        data: {
          ...(name !== undefined ? { name: String(name).trim() } : {}),
          ...(village !== undefined ? { village: String(village).trim() } : {}),
          ...(leaderName !== undefined ? { leaderName } : {}),
        },
      });
      await writeAudit(tx, req, {
        module: 'SHG Groups',
        action: 'SHG_GROUP_UPDATED',
        recordId: existing.code,
        description: `Updated SHG group ${existing.code} (${row.name}).`,
      });
      return row;
    });
    return res.json({ success: true, data: updated });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not update SHG group.');
  }
});

// DELETE /api/v1/shg/groups/:id — blocked with 409 while members exist
shgRouter.delete('/groups/:id', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const existing = await db.shgGroup.findFirst({
      where: { OR: [{ id: req.params.id }, { code: req.params.id }] },
    });
    if (!existing) return res.status(404).json({ success: false, message: 'SHG group not found.' });
    const memberCount = await db.shgMember.count({ where: { shgId: existing.id } });
    if (memberCount > 0) {
      return res.status(409).json({
        success: false,
        message: `Cannot delete ${existing.code}: ${memberCount} member(s) still belong to it. Remove the members first.`,
      });
    }
    await db.$transaction(async (tx) => {
      await tx.shgGroup.delete({ where: { id: existing.id } });
      await writeAudit(tx, req, {
        module: 'SHG Groups',
        action: 'SHG_GROUP_DELETED',
        recordId: existing.code,
        description: `Deleted SHG group ${existing.code} (${existing.name}).`,
      });
    });
    return res.json({ success: true, message: 'SHG group deleted.' });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not delete SHG group.');
  }
});

// GET /api/v1/shg/groups/:id/members — members of one group
shgRouter.get('/groups/:id/members', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const group = await db.shgGroup.findFirst({
      where: { OR: [{ id: req.params.id }, { code: req.params.id }] },
    });
    if (!group) return res.status(404).json({ success: false, message: 'SHG group not found.' });
    const members = await db.shgMember.findMany({
      where: { shgId: group.id },
      orderBy: { createdAt: 'asc' },
    });
    return res.json({ success: true, count: members.length, data: members });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not list SHG members.');
  }
});

// POST /api/v1/shg/groups/:id/members — add a member; group memberCount is recomputed server-side
shgRouter.post('/groups/:id/members', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
    const tenantId = req.tenant!.id;
  try {
    const { name, phone = '', role = 'Member', farmerId } = req.body;
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ success: false, message: 'name is required.' });
    }
    const group = await db.shgGroup.findFirst({
      where: { OR: [{ id: req.params.id }, { code: req.params.id }] },
    });
    if (!group) return res.status(404).json({ success: false, message: 'SHG group not found.' });
    if (farmerId) {
      const farmer = await db.farmer.findUnique({ where: { id: String(farmerId) } });
      if (!farmer) return res.status(404).json({ success: false, message: 'Farmer not found for the given farmerId.' });
    }
    const created = await db.$transaction(async (tx) => {
      const row = await tx.shgMember.create({
        data: {
          tenantId,
          shgId: group.id,
          farmerId: farmerId ? String(farmerId) : null,
          name: name.trim(),
          phone: String(phone),
          role: role || 'Member',
        },
      });
      const count = await tx.shgMember.count({ where: { shgId: group.id } });
      await tx.shgGroup.update({ where: { id: group.id }, data: { memberCount: count } });
      await writeAudit(tx, req, {
        module: 'SHG Groups',
        action: 'SHG_MEMBER_ADDED',
        recordId: group.code,
        description: `Added ${name.trim()} to SHG group ${group.code} (${group.name}). Group now has ${count} member(s).`,
      });
      return row;
    });
    return res.status(201).json({ success: true, data: created });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not add SHG member.');
  }
});

// GET /api/v1/shg/members — all members, optionally filtered by shgId
shgRouter.get('/members', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const { shgId } = req.query;
    const where: any = {};
    if (typeof shgId === 'string' && shgId) where.shgId = shgId;
    const members = await db.shgMember.findMany({ where, orderBy: { createdAt: 'desc' } });
    return res.json({ success: true, count: members.length, data: members });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not list SHG members.');
  }
});

// DELETE /api/v1/shg/members/:id — removes the member and recomputes the group count
shgRouter.delete('/members/:id', async (req: AuthenticatedRequest, res: Response) => {
    const db = getTenantDb(req);
  try {
    const existing = await db.shgMember.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ success: false, message: 'SHG member not found.' });
    await db.$transaction(async (tx) => {
      await tx.shgMember.delete({ where: { id: existing.id } });
      const count = await tx.shgMember.count({ where: { shgId: existing.shgId } });
      await tx.shgGroup.updateMany({ where: { id: existing.shgId }, data: { memberCount: count } });
      await writeAudit(tx, req, {
        module: 'SHG Groups',
        action: 'SHG_MEMBER_REMOVED',
        recordId: existing.shgId,
        description: `Removed ${existing.name} from its SHG group. Group now has ${count} member(s).`,
      });
    });
    return res.json({ success: true, message: 'SHG member removed.' });
  } catch (error: any) {
    return handleRouteError(res, error, 'Could not remove SHG member.');
  }
});
