// Author: Preston Lee

import { Prisma, type ServerJob } from '@prisma/client';
import type { EnqueueJobOptions, EnqueuedJob, JobDb, JobProgressUpdate, ServerJobStatus } from './types.ts';

export const DEFAULT_SERVER_JOB_LEASE_MS = 300_000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;

export function parseJobPayload(payload: unknown): Record<string, unknown> {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) return payload as Record<string, unknown>;
  return {};
}

export async function enqueueJob(
  db: JobDb,
  jobType: string,
  payload: Record<string, unknown>,
  options: EnqueueJobOptions = {},
): Promise<EnqueuedJob> {
  if (options.idempotencyKey) return insertIdempotent(db, jobType, payload, options);
  const job = await db.serverJob.create({
    data: {
      jobType,
      status: 'pending',
      payloadJson: payload as Prisma.InputJsonValue,
      availableAt: options.availableAt ?? new Date(),
      scheduleId: options.scheduleId ?? null,
      createdByUserId: options.createdByUserId ?? null,
      priority: options.priority ?? 0,
      maxAttempts: options.maxAttempts ?? 3,
      retryUntil: options.retryUntil ?? null,
    },
  });
  return { id: job.id, status: job.status, jobType: job.jobType, created: true };
}

async function insertIdempotent(db: JobDb, jobType: string, payload: Record<string, unknown>, options: EnqueueJobOptions): Promise<EnqueuedJob> {
  const rows = await db.$queryRaw<Array<ServerJob & { created: boolean }>>`
    WITH inserted AS (
      INSERT INTO "ServerJob" (
        "jobType", status, "payloadJson", "availableAt", "idempotencyKey",
        "scheduleId", "createdByUserId", priority, "maxAttempts", "retryUntil", "createdAt", "updatedAt"
      ) VALUES (
        ${jobType}, 'pending', ${JSON.stringify(payload)}::jsonb, ${options.availableAt ?? new Date()},
        ${options.idempotencyKey ?? null}, ${options.scheduleId ?? null}::uuid, ${options.createdByUserId ?? null}::uuid,
        ${options.priority ?? 0}, ${options.maxAttempts ?? 3}, ${options.retryUntil ?? null}, now(), now()
      )
      ON CONFLICT ("idempotencyKey") DO NOTHING
      RETURNING *
    )
    SELECT inserted.*, true AS created FROM inserted
    UNION ALL
    SELECT sj.*, false AS created FROM "ServerJob" sj
    WHERE sj."idempotencyKey" = ${options.idempotencyKey ?? null}
      AND NOT EXISTS (SELECT 1 FROM inserted)
    LIMIT 1`;
  const row = rows[0];
  if (row) return { id: row.id, status: row.status, jobType: row.jobType, created: Boolean(row.created) };
  const existing = await db.serverJob.findUnique({ where: { idempotencyKey: options.idempotencyKey } });
  if (!existing) throw new Error('Idempotent job no longer available; retry the request');
  return { id: existing.id, status: existing.status, jobType: existing.jobType, created: false };
}

export async function claimNextServerJob(db: JobDb, workerId: string, leaseMs = DEFAULT_SERVER_JOB_LEASE_MS): Promise<ServerJob | null> {
  const rows = await db.$queryRaw<ServerJob[]>`
    UPDATE "ServerJob" AS job
    SET status = 'running', "lockedAt" = now(), "lockedBy" = ${workerId},
      "leaseExpiresAt" = now() + (${leaseMs} * interval '1 millisecond'),
      "startedAt" = COALESCE(job."startedAt", now()), "updatedAt" = now()
    WHERE job.id = (
      SELECT id FROM "ServerJob"
      WHERE status = 'pending' AND "availableAt" <= now()
      ORDER BY priority DESC, "availableAt", "createdAt", id
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    RETURNING job.*`;
  return rows[0] ?? null;
}

export async function heartbeatServerJob(db: JobDb, jobId: string, workerId: string, leaseMs = DEFAULT_SERVER_JOB_LEASE_MS): Promise<boolean> {
  const result = await db.serverJob.updateMany({
    where: { id: jobId, status: 'running', lockedBy: workerId, leaseExpiresAt: { gt: new Date() } },
    data: { leaseExpiresAt: new Date(Date.now() + leaseMs), updatedAt: new Date() },
  });
  return result.count > 0;
}

export async function updateServerJobProgress(db: JobDb, jobId: string, workerId: string, update: JobProgressUpdate): Promise<void> {
  const data: Prisma.ServerJobUpdateManyMutationInput = { updatedAt: new Date() };
  if (update.progressPct !== undefined) data.progressPct = Math.min(100, Math.max(0, Math.round(update.progressPct)));
  if (update.processedItems !== undefined) data.processedItems = Math.max(0, Math.round(update.processedItems));
  if (update.totalItems !== undefined) data.totalItems = Math.max(0, Math.round(update.totalItems));
  if (update.currentStep !== undefined) data.currentStep = Math.max(0, Math.round(update.currentStep));
  if (update.totalSteps !== undefined) data.totalSteps = Math.max(0, Math.round(update.totalSteps));
  await db.serverJob.updateMany({ where: { id: jobId, status: 'running', lockedBy: workerId }, data });
}

export async function isServerJobCancelled(db: JobDb, jobId: string): Promise<boolean> {
  const job = await db.serverJob.findUnique({ where: { id: jobId }, select: { status: true } });
  return job?.status === 'cancelled';
}

export async function completeServerJob(db: JobDb, jobId: string, workerId: string, result: Record<string, unknown> | void): Promise<boolean> {
  const updated = await db.serverJob.updateMany({
    where: { id: jobId, status: 'running', lockedBy: workerId, leaseExpiresAt: { gt: new Date() } },
    data: {
      status: 'completed', ...(result?.['pending'] === true ? {} : { progressPct: 100 }),
      resultJson: (result ?? { success: true }) as Prisma.InputJsonValue,
      completedAt: new Date(), lockedAt: null, lockedBy: null, leaseExpiresAt: null, errorMessage: null, updatedAt: new Date(),
    },
  });
  return updated.count > 0;
}

export async function failServerJob(db: JobDb, jobId: string, workerId: string, errorMessage: string): Promise<boolean> {
  const updated = await db.serverJob.updateMany({
    where: { id: jobId, status: 'running', lockedBy: workerId, leaseExpiresAt: { gt: new Date() } },
    data: {
      status: 'failed', errorMessage: errorMessage.slice(0, 2000), completedAt: new Date(),
      lockedAt: null, lockedBy: null, leaseExpiresAt: null, updatedAt: new Date(),
    },
  });
  return updated.count > 0;
}

export async function failServerJobOrRetry(db: JobDb, jobId: string, workerId: string, errorMessage: string): Promise<'failed' | 'retry' | 'cancelled' | 'ownership_lost'> {
  const job = await db.serverJob.findUnique({ where: { id: jobId } });
  if (!job || job.status !== 'running' || job.lockedBy !== workerId) {
    return (await isServerJobCancelled(db, jobId)) ? 'cancelled' : 'ownership_lost';
  }
  const nextAttempt = job.attempt + 1;
  const expired = job.retryUntil != null && job.retryUntil.getTime() <= Date.now();
  if (expired || nextAttempt >= job.maxAttempts) {
    const failed = await failServerJob(db, jobId, workerId, errorMessage);
    if (failed && job.jobType === 'alert.deliver') await finishFailedDelivery(db,job.payloadJson,expired ? 'expired' : 'failed',errorMessage);
    return failed ? 'failed' : 'ownership_lost';
  }
  const backoffMs = job.jobType === 'alert.deliver' ? Math.min(3_600_000,60_000 * (2 ** Math.min(6,job.attempt))) : Math.min(MAX_BACKOFF_MS, 1000 * (2 ** Math.min(9,nextAttempt)));
  const availableAt = new Date(Math.min(Date.now()+backoffMs,job.retryUntil?.getTime() ?? Infinity));
  const updated = await db.serverJob.updateMany({
    where: { id: jobId, status: 'running', lockedBy: workerId, leaseExpiresAt: { gt: new Date() } },
    data: {
      status: 'pending', attempt: nextAttempt, errorMessage: errorMessage.slice(0, 2000),
      availableAt, startedAt: null, lockedAt: null, lockedBy: null, leaseExpiresAt: null, updatedAt: new Date(),
    },
  });
  if (updated.count && job.jobType === 'alert.deliver') {
    const deliveryId = parseJobPayload(job.payloadJson)['deliveryId'];
    if (typeof deliveryId === 'string') await db.alertDelivery.updateMany({ where: { id: deliveryId, status: { in: ['pending','running'] } }, data: { status: 'pending', nextAttemptAt: availableAt, lastError: errorMessage.slice(0,2000), updatedAt: new Date() } });
  }
  return updated.count > 0 ? 'retry' : 'ownership_lost';
}

async function finishFailedDelivery(db: JobDb, payload: unknown, status: 'failed' | 'expired', message: string): Promise<void> {
  const deliveryId = parseJobPayload(payload)['deliveryId'];
  if (typeof deliveryId === 'string') await db.alertDelivery.updateMany({ where: { id: deliveryId, status: { in: ['pending','running'] } }, data: { status, nextAttemptAt: null, lastError: message.slice(0,2000), updatedAt: new Date() } });
}

export async function deferServerJob(db: JobDb, jobId: string, workerId: string, availableAt: Date): Promise<boolean> {
  const updated = await db.serverJob.updateMany({ where: { id: jobId, status: 'running', lockedBy: workerId, leaseExpiresAt: { gt: new Date() } }, data: { status: 'pending', availableAt, lockedAt: null, lockedBy: null, leaseExpiresAt: null, updatedAt: new Date() } });
  if (updated.count) {
    const job = await db.serverJob.findUnique({ where: { id: jobId } });
    const deliveryId = parseJobPayload(job?.payloadJson)['deliveryId'];
    if (job?.jobType === 'alert.deliver' && typeof deliveryId === 'string') await db.alertDelivery.updateMany({ where: { id: deliveryId, status: 'pending' }, data: { nextAttemptAt: availableAt, updatedAt: new Date() } });
  }
  return updated.count > 0;
}

export async function releaseServerJob(db: JobDb, jobId: string, workerId: string): Promise<boolean> {
  const updated = await db.serverJob.updateMany({
    where: { id: jobId, status: 'running', lockedBy: workerId },
    data: { status: 'pending', availableAt: new Date(), startedAt: null, lockedAt: null, lockedBy: null, leaseExpiresAt: null, updatedAt: new Date() },
  });
  if (updated.count > 0) {
    const job = await db.serverJob.findUnique({ where: { id: jobId } });
    const deliveryId = parseJobPayload(job?.payloadJson)['deliveryId'];
    if (job?.jobType === 'alert.deliver' && typeof deliveryId === 'string') {
      await db.alertDelivery.updateMany({ where: { id: deliveryId, status: 'running' }, data: { status: 'pending', nextAttemptAt: new Date(), updatedAt: new Date() } });
    }
  }
  return updated.count > 0;
}

export async function cancelServerJob(db: JobDb, jobId: string): Promise<ServerJob | null> {
  const updated = await db.serverJob.updateMany({
    where: { id: jobId, status: { in: ['pending', 'running'] } },
    data: { status: 'cancelled', completedAt: new Date(), lockedAt: null, lockedBy: null, leaseExpiresAt: null, updatedAt: new Date() },
  });
  if (updated.count > 0) {
    const job = await db.serverJob.findUnique({ where: { id: jobId } });
    const deliveryId = parseJobPayload(job?.payloadJson)['deliveryId'];
    if (job?.jobType === 'alert.deliver' && typeof deliveryId === 'string') await db.alertDelivery.updateMany({ where: { id: deliveryId, status: { in: ['pending','running'] } }, data: { status: 'cancelled', nextAttemptAt: null, updatedAt: new Date() } });
  }
  if (updated.count === 0) return db.serverJob.findUnique({ where: { id: jobId } });
  return db.serverJob.findUnique({ where: { id: jobId } });
}

export async function requeueStaleServerJobs(db: JobDb): Promise<number> {
  const rows = await db.$queryRaw<Array<{ id: string; status: ServerJobStatus }>>`
    WITH stale AS (
      SELECT id, attempt, "maxAttempts", "errorMessage", "jobType", "retryUntil"
      FROM "ServerJob"
      WHERE status = 'running' AND "leaseExpiresAt" <= now()
      FOR UPDATE SKIP LOCKED
    )
    UPDATE "ServerJob" AS job
    SET status = CASE WHEN (s.attempt + 1 >= s."maxAttempts" OR s."retryUntil" <= now()) THEN 'failed' ELSE 'pending' END,
      attempt = s.attempt + 1,
      "errorMessage" = CASE WHEN (s.attempt + 1 >= s."maxAttempts" OR s."retryUntil" <= now())
        THEN COALESCE(s."errorMessage", 'Job exceeded maximum attempts after lease expiry')
        ELSE job."errorMessage" END,
      "completedAt" = CASE WHEN (s.attempt + 1 >= s."maxAttempts" OR s."retryUntil" <= now()) THEN now() ELSE NULL END,
      "availableAt" = CASE WHEN (s.attempt + 1 < s."maxAttempts" AND (s."retryUntil" IS NULL OR s."retryUntil" > now()))
        THEN LEAST(COALESCE(s."retryUntil",'infinity'::timestamptz),now() + (CASE WHEN s."jobType"='alert.deliver' THEN LEAST(3600,60*power(2,LEAST(6,s.attempt))::int) ELSE LEAST(300,power(2,LEAST(9,s.attempt+1))::int) END * interval '1 second'))
        ELSE job."availableAt" END,
      "startedAt" = CASE WHEN (s.attempt + 1 >= s."maxAttempts" OR s."retryUntil" <= now()) THEN job."startedAt" ELSE NULL END,
      "lockedAt" = NULL, "lockedBy" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = now()
    FROM stale s
    WHERE job.id = s.id
    RETURNING job.id, job.status`;
  // Also repair a crash between a queue cancellation/retry write and its delivery update.
  await db.$executeRaw`WITH recovered AS (
    SELECT d.id, CASE WHEN j.status='failed' THEN CASE WHEN d.deadline<=now() THEN 'expired' ELSE 'failed' END
        WHEN j.status='cancelled' THEN 'cancelled' ELSE 'pending' END AS status,
      CASE WHEN j.status='pending' THEN j."availableAt" ELSE NULL END AS "nextAttemptAt",
      COALESCE(j."errorMessage",d."lastError") AS "lastError"
    FROM "AlertDelivery" d JOIN "ServerJob" j ON j."idempotencyKey"='alert.deliver:' || d.id::text
    WHERE d.status IN ('pending','running') AND j.status IN ('failed','pending','cancelled')
  ) UPDATE "AlertDelivery" d SET status=r.status,"nextAttemptAt"=r."nextAttemptAt","lastError"=r."lastError","updatedAt"=now()
    FROM recovered r WHERE d.id=r.id AND (d.status IS DISTINCT FROM r.status
      OR d."nextAttemptAt" IS DISTINCT FROM r."nextAttemptAt" OR d."lastError" IS DISTINCT FROM r."lastError")`;
  return rows.length;
}

export async function deleteTerminalServerJobs(
  db: JobDb,
  options: { statuses: string[]; before: Date | null; after: Date | null; limit: number; order: 'oldest' | 'newest'; exceptId?: string },
): Promise<number> {
  const chunk = options.limit === 0 ? 1000 : Math.min(1000, options.limit);
  if (chunk <= 0 || options.statuses.length === 0) return 0;
  const order = options.order === 'newest'
    ? Prisma.sql`ORDER BY job."createdAt" DESC, job.id`
    : Prisma.sql`ORDER BY job."createdAt" ASC, job.id`;
  const rows = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    DELETE FROM "ServerJob" WHERE id IN (
      SELECT job.id FROM "ServerJob" job
      WHERE job.status IN (${Prisma.join(options.statuses)})
        AND (${options.exceptId ?? null}::uuid IS NULL OR job.id <> ${options.exceptId ?? null}::uuid)
        AND (${options.before}::timestamptz IS NULL OR job."createdAt" < ${options.before}::timestamptz)
        AND (${options.after}::timestamptz IS NULL OR job."createdAt" > ${options.after}::timestamptz)
        -- Recovery needs this row if a process died between the queue and delivery updates.
        AND (job."jobType" <> 'alert.deliver' OR NOT EXISTS (
          SELECT 1 FROM "AlertDelivery" delivery
          WHERE job."idempotencyKey" = 'alert.deliver:' || delivery.id::text
            AND delivery.status IN ('pending','running')
        ))
      ${order}
      LIMIT ${chunk}
    )
    RETURNING id`);
  return rows.length;
}
