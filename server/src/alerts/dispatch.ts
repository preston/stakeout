import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { deliver } from './adapters.ts';
import { failureScreenshotUrl, type AlertPayload } from './payload.ts';
import { JobDeferredError, type JobContext } from '../server-jobs/types.ts';

export const ALERT_LIFETIME_MS = 24 * 60 * 60 * 1000;

/** This is an outbox write: callers must use the observation transaction. */
export async function persistAlertEvent(client: PoolClient, dashboardId: string, serviceId: string, incidentId: string, payload: AlertPayload): Promise<string> {
  const eventId = randomUUID();
  const at = new Date(payload.at);
  const immutable = { ...payload, event_id: eventId, incident_id: incidentId };
  await client.query(`INSERT INTO "AlertEvent" (id,"serviceId","dashboardId","incidentId","createdAt","payloadJson") VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
    [eventId, serviceId, dashboardId, incidentId, at, JSON.stringify(immutable)]);
  const destinations = await client.query<{ id: string }>(`SELECT d.id FROM "AlertDestination" d JOIN "DashboardAlertDestination" j ON j."destinationId"=d.id WHERE j."dashboardId"=$1 AND d.enabled FOR SHARE OF d`, [dashboardId]);
  for (const destination of destinations.rows) {
    const deliveryId = randomUUID();
    const deadline = new Date(at.getTime() + ALERT_LIFETIME_MS);
    await client.query(`INSERT INTO "AlertDelivery" (id,"eventId","destinationId",status,attempt,"nextAttemptAt",deadline,"createdAt","updatedAt") VALUES ($1,$2,$3,'pending',0,$4,$5,$4,$4)`, [deliveryId,eventId,destination.id,at,deadline]);
    await client.query(`INSERT INTO "ServerJob" ("jobType",status,"payloadJson","idempotencyKey","maxAttempts","retryUntil",priority,"availableAt","createdAt","updatedAt") VALUES ('alert.deliver','pending',$1::jsonb,$2,64,$3,10,$4,$4,$4)`,
      [JSON.stringify({ deliveryId }), `alert.deliver:${deliveryId}`, deadline, at]);
  }
  return eventId;
}

interface DeliveryRow {
  id: string; eventId: string; destinationId: string | null; status: string; attempt: number; deadline: Date;
  payloadJson: AlertPayload; serviceId: string; dashboardId: string; incidentId: string; sequence: bigint;
  destinationEnabled: boolean | null; kind: string | null; config: Record<string, unknown> | null;
  isPublic: boolean | null; failureScreenshotHash: string | null; failureScreenshotIncidentId: string | null;
}

/** Each destination has independent work. An uncertain remote acknowledgement may be retried. */
export async function deliverAlertJob(ctx: JobContext): Promise<Record<string, unknown>> {
  const deliveryId = ctx.payload['deliveryId'];
  if (typeof deliveryId !== 'string' || !/^[0-9a-f-]{36}$/i.test(deliveryId)) throw new Error('deliveryId must be a UUID');
  const rows = await ctx.prisma.$queryRaw<DeliveryRow[]>`
    SELECT d.*, e."payloadJson",e."serviceId",e."dashboardId",e."incidentId",e.sequence,
      a.enabled AS "destinationEnabled",a.kind,a.config,b.public AS "isPublic",
      s."failureScreenshotHash",s."failureScreenshotIncidentId"
    FROM "AlertDelivery" d JOIN "AlertEvent" e ON e.id=d."eventId"
    LEFT JOIN "AlertDestination" a ON a.id=d."destinationId"
    LEFT JOIN "Dashboard" b ON b.id=e."dashboardId"
    LEFT JOIN "Service" s ON s.id=e."serviceId"
    WHERE d.id=${deliveryId}::uuid`;
  const delivery = rows[0];
  if (!delivery || ['delivered','failed','expired','cancelled'].includes(delivery.status)) return { skipped: true };
  if (delivery.deadline.getTime() <= Date.now()) {
    await ctx.prisma.alertDelivery.updateMany({ where: { id: deliveryId, status: { in: ['pending','running'] } }, data: { status: 'expired', nextAttemptAt: null, updatedAt: new Date() } });
    return { expired: true };
  }
  if (!delivery.destinationEnabled || !delivery.destinationId || !delivery.kind || !delivery.config) {
    await ctx.prisma.alertDelivery.updateMany({ where: { id: deliveryId, status: { in: ['pending','running'] } }, data: { status: 'cancelled', nextAttemptAt: null, updatedAt: new Date() } });
    return { cancelled: true };
  }
  const earlier = await ctx.prisma.$queryRaw<Array<{ nextAttemptAt: Date | null; deadline: Date }>>`
    SELECT d."nextAttemptAt",d.deadline FROM "AlertDelivery" d JOIN "AlertEvent" e ON e.id=d."eventId"
    WHERE d."destinationId"=${delivery.destinationId}::uuid AND e."serviceId"=${delivery.serviceId}::uuid
      AND e.sequence < ${delivery.sequence} AND d.status IN ('pending','running')
    ORDER BY e.sequence LIMIT 1`;
  if (earlier.length) {
    const retryAt = Math.min(delivery.deadline.getTime(), Math.max(Date.now() + 1000, Math.min(earlier[0]!.deadline.getTime(), earlier[0]!.nextAttemptAt?.getTime() ?? Date.now()+1000)));
    throw new JobDeferredError(new Date(retryAt));
  }
  if (await ctx.isCancelled()) return { cancelled: true };
  const updated = await ctx.prisma.alertDelivery.updateMany({ where: { id: deliveryId, status: { in: ['pending','running'] } }, data: { status: 'running', attempt: { increment: 1 }, nextAttemptAt: null, updatedAt: new Date() } });
  if (!updated.count) return { cancelled: true };
  const payload = { ...delivery.payloadJson };
  delete payload.failure_screenshot_url;
  if (delivery.isPublic && delivery.failureScreenshotIncidentId === delivery.incidentId) {
    const url = failureScreenshotUrl(ctx.publicUrl ?? '',delivery.dashboardId,delivery.serviceId,delivery.failureScreenshotHash,true);
    if (url) payload.failure_screenshot_url = url;
  }
  try {
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(Math.max(1, delivery.deadline.getTime() - Date.now()))]);
    await deliver(delivery.kind,delivery.config,payload,ctx.smtp ?? null,signal);
    if (await ctx.isCancelled()) return { cancelled: true };
    await ctx.prisma.alertDelivery.updateMany({ where: { id: deliveryId, status: 'running' }, data: { status: 'delivered', deliveredAt: new Date(), nextAttemptAt: null, lastError: null, updatedAt: new Date() } });
    return { delivered: true, eventId: delivery.eventId };
  } catch (error) {
    const cancelled = await ctx.isCancelled();
    if (!cancelled) await ctx.prisma.alertDelivery.updateMany({ where: { id: deliveryId, status: 'running' }, data: { status: 'pending', lastError: error instanceof Error ? error.message.slice(0,2000) : 'Delivery failed', updatedAt: new Date() } });
    throw error;
  }
}
