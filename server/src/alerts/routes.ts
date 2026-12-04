import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { Prisma, PrismaClient } from '@prisma/client';
import { ApiError, notFound, nullableString, requireUuid } from '../api/errors.ts';
import { requirePrivilege } from '../auth/routes.ts';
import { STAKEOUT_PRIV_DASHBOARD_MANAGE, STAKEOUT_PRIV_SYSTEM_MANAGE, type AlertKind, type AlertDestinationDto, type AlertDeliveryDto, type AlertDeliveryListResponse } from '@stakeout/core';
import type { SmtpSettings } from '../config.ts';
import { deliver } from './adapters.ts';
import { ALERT_KINDS, destinationConfig } from './config.ts';
import type { AlertPayload } from './payload.ts';

export function alertDestinationRouter(prisma: PrismaClient, smtp: SmtpSettings | null) {
  const router = Router();
  const testLimit = rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false,
    message: { message: 'Too many alert tests. Try again shortly.' } });
  router.use('/admin/alert-destinations', requirePrivilege(STAKEOUT_PRIV_SYSTEM_MANAGE), (_request, response, next) => { response.set('Cache-Control', 'no-store'); next(); });
  const manage = requirePrivilege(STAKEOUT_PRIV_SYSTEM_MANAGE);
  router.get('/alert-destinations', requirePrivilege(STAKEOUT_PRIV_DASHBOARD_MANAGE), async (_request,response) => {
    response.set('Cache-Control','no-store');
    response.json(await prisma.alertDestination.findMany({select:{id:true,name:true,kind:true,enabled:true},orderBy:{name:'asc'}}));
  });
  router.get('/admin/alert-deliveries',manage,async (request,response) => {
    const page=Math.max(1,Math.min(1_000_000,Math.floor(Number(request.query['page'])||1)));
    const limit=Math.max(1,Math.min(100,Math.floor(Number(request.query['limit'])||100)));
    type DeliveryRow = Omit<AlertDeliveryDto, 'nextAttemptAt' | 'deadline' | 'deliveredAt' | 'createdAt'> & {nextAttemptAt:Date|null;deadline:Date;deliveredAt:Date|null;createdAt:Date};
    const rows=await prisma.$queryRaw<DeliveryRow[]>`
      SELECT d.id,d."eventId",e."incidentId",e."serviceId",e."dashboardId",d."destinationId",a.name AS "destinationName",
        e."payloadJson"->>'event' AS event,d.status,d.attempt,d."nextAttemptAt",d.deadline,d."lastError",d."deliveredAt",d."createdAt"
      FROM "AlertDelivery" d JOIN "AlertEvent" e ON e.id=d."eventId" LEFT JOIN "AlertDestination" a ON a.id=d."destinationId"
      ORDER BY e.sequence DESC,d.id LIMIT ${limit} OFFSET ${(page-1)*limit}`;
    const total=await prisma.alertDelivery.count();
    const result: AlertDeliveryListResponse = {deliveries:rows.map(row=>({...row,nextAttemptAt:row.nextAttemptAt?.toISOString()??null,deadline:row.deadline.toISOString(),deliveredAt:row.deliveredAt?.toISOString()??null,createdAt:row.createdAt.toISOString()})),pagination:{page,limit,total,total_pages:Math.ceil(total/limit)}};
    response.set('Cache-Control','no-store').json(result);
  });

  router.get('/admin/alert-destinations', async (_request, response) => {
    const destinations = await prisma.alertDestination.findMany({ orderBy: { name: 'asc' } });
    response.json(destinations.map(destinationDto));
  });
  router.get('/admin/alert-destinations/capabilities', (_request, response) => {
    response.json({ smtp: smtp != null });
  });
  router.get('/admin/alert-destinations/:id', async (request, response) => {
    response.json(destinationDto(await destinationFor(prisma, request.params.id)));
  });
  router.post('/admin/alert-destinations', manage, async (request, response) => {
    const input = body(request.body);
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new ApiError(422, {enabled:['must be a boolean']});
    const name = await uniqueName(prisma, requiredName(input.name));
    const kind = requiredKind(input.kind);
    const created = await prisma.alertDestination.create({ data: {
      name, kind, enabled: input.enabled !== false, config: destinationConfig(kind, input.config) as Prisma.InputJsonValue,
    } });
    response.location(`/admin/alert-destinations/${created.id}`).status(201).json(destinationDto(created));
  });
  router.patch('/admin/alert-destinations/:id', manage, async (request, response) => {
    const existing = await destinationFor(prisma, request.params.id);
    const input = body(request.body);
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new ApiError(422, {enabled:['must be a boolean']});
    const name = input.name === undefined ? existing.name : await uniqueName(prisma, requiredName(input.name), existing.id);
    const kind = input.kind === undefined ? existing.kind : requiredKind(input.kind);
    const config = input.config === undefined && kind === existing.kind
      ? existing.config : destinationConfig(kind, input.config ?? {}, kind === existing.kind ? existing.config as Record<string, unknown> : undefined);
    const updated = await prisma.$transaction(async transaction => {
      const saved = await transaction.alertDestination.update({ where: { id: existing.id }, data: {
      name, kind, ...(typeof input.enabled === 'boolean' ? { enabled: input.enabled } : {}), config: config as Prisma.InputJsonValue,
    } });
      if (!saved.enabled) await cancelPendingDeliveries(transaction,existing.id);
      return saved;
    });
    response.json(destinationDto(updated));
  });
  router.post('/admin/alert-destinations/:id/duplicate',manage,async (request,response) => {
    const existing=await destinationFor(prisma,request.params.id);
    const name=await uniqueName(prisma,requiredName(body(request.body).name));
    const saved=await prisma.alertDestination.create({data:{name,kind:existing.kind,enabled:existing.enabled,config:existing.config as Prisma.InputJsonValue}});
    response.location(`/admin/alert-destinations/${saved.id}`).status(201).json(destinationDto(saved));
  });
  router.delete('/admin/alert-destinations/:id', manage, async (request, response) => {
    const existing = await destinationFor(prisma, request.params.id);
    await prisma.$transaction(async transaction => { await cancelPendingDeliveries(transaction,existing.id); await transaction.alertDestination.delete({ where: { id: existing.id } }); });
    response.status(204).end();
  });
  router.post('/admin/alert-destinations/:id/test', manage, testLimit, async (request, response) => {
    const destination = await destinationFor(prisma, request.params.id);
    if (destination.kind === 'email' && !smtp) {
      throw new ApiError(422, { message: 'SMTP is not configured. Set STAKEOUT_SERVER_SMTP_HOST and STAKEOUT_SERVER_SMTP_FROM.' });
    }
    const payload: AlertPayload = {
      event: 'destination.test', at: new Date().toISOString(), state: null, previous_state: null, reason: null,
      dashboard: { id: destination.id, name: destination.name }, service: null,
    };
    try {
      await deliver(destination.kind, destination.config as Record<string, unknown>, payload, smtp);
    } catch (error) {
      throw new ApiError(502, { message: error instanceof Error ? error.message : 'Alert test failed.' });
    }
    response.json({ ok: true });
  });
  return router;
}

function body(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiError(400, { message: 'Expected an alert destination.' });
  return value as Record<string, unknown>;
}

function requiredName(value: unknown): string {
  const name = nullableString(value)?.trim() ?? '';
  if (!name) throw new ApiError(422, { name: ["can't be blank"] });
  return name;
}

async function uniqueName(prisma: PrismaClient, name: string, exceptId?: string): Promise<string> {
  const conflict = await prisma.alertDestination.findFirst({
    where: { name, ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { id: true },
  });
  if (conflict) throw new ApiError(422, { name: ['has already been taken'] });
  return name;
}

function requiredKind(value: unknown): string {
  if (typeof value !== 'string' || !ALERT_KINDS.includes(value as typeof ALERT_KINDS[number])) throw new ApiError(422, { kind: ['is not supported'] });
  return value;
}

async function destinationFor(prisma: PrismaClient, id: string | string[] | undefined) {
  const destination = await prisma.alertDestination.findUnique({ where: { id: requireUuid(typeof id === 'string' ? id : '') } });
  if (!destination) notFound();
  return destination;
}

function destinationDto(destination: { id: string; name: string; kind: string; enabled: boolean; config: unknown; createdAt: Date; updatedAt: Date }): AlertDestinationDto {
  const original=destination.config && typeof destination.config==='object' ? destination.config as Record<string,unknown> : {};
  const config={...original};
  const urlKind=['webhook','slack','discord'].includes(destination.kind);
  if (urlKind) delete config['url'];
  if (destination.kind==='zulip') delete config['apiKey'];
  return {
    secrets:{url:urlKind && typeof original['url']==='string' && original['url'].length>0,apiKey:destination.kind==='zulip' && typeof original['apiKey']==='string' && original['apiKey'].length>0},
    id: destination.id, name: destination.name, kind: destination.kind as AlertKind, enabled: destination.enabled,
    config, created_at: destination.createdAt.toISOString(), updated_at: destination.updatedAt.toISOString(),
  };
}

async function cancelPendingDeliveries(db: Prisma.TransactionClient,destinationId:string):Promise<void> {
  await db.$executeRaw`UPDATE "ServerJob" j SET status='cancelled',"completedAt"=now(),"lockedAt"=NULL,"lockedBy"=NULL,"leaseExpiresAt"=NULL,"updatedAt"=now()
    FROM "AlertDelivery" d WHERE d."destinationId"=${destinationId}::uuid AND d.status IN ('pending','running')
      AND j."jobType"='alert.deliver' AND j."idempotencyKey"='alert.deliver:' || d.id::text AND j.status IN ('pending','running')`;
  await db.alertDelivery.updateMany({where:{destinationId,status:{in:['pending','running']}},data:{status:'cancelled',nextAttemptAt:null,updatedAt:new Date()}});
}
