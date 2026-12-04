// Author: Preston Lee

import type { Pool } from 'pg';
import { pruneHistoryBatch } from '../history/recording.ts';
import { deleteTerminalServerJobs } from './queue.ts';
import { historyPrunePayload, screenshotClearPayload, serverJobsPrunePayload } from './payloads.ts';
import { registerJobType } from './registry.ts';
import { deliverAlertJob } from '../alerts/dispatch.ts';
import type { JobContext } from './types.ts';

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function historyRetentionPending(pool: Pool, asOf: Date): Promise<boolean> {
  const pending = await pool.query<{ pending: boolean }>(`SELECT EXISTS (
    SELECT 1 FROM "Service" s JOIN "Dashboard" d ON d.id = s."dashboardId"
    WHERE d."availabilityRetentionDays" IS NOT NULL
      AND (s."availabilityPrunedBefore" IS NULL OR s."availabilityPrunedBefore" < $1::timestamptz - d."availabilityRetentionDays" * interval '1 day')
    UNION ALL
    SELECT 1 FROM "AvailabilityInterval" i JOIN "Service" s ON s.id=i."serviceId"
    WHERE i."endedAt" IS NOT NULL AND i."endedAt"<=s."availabilityPrunedBefore"
    UNION ALL
    SELECT 1 FROM "PerformanceAggregate" p
    JOIN "Service" s ON s.id = p."serviceId" JOIN "Dashboard" d ON d.id = s."dashboardId"
    WHERE (p.resolution = 'hour' AND d."hourlyRetentionDays" IS NOT NULL
        AND p."bucketStart" + interval '1 hour' <= $1::timestamptz - d."hourlyRetentionDays" * interval '1 day')
      OR (p.resolution = 'day' AND d."dailyRetentionDays" IS NOT NULL
        AND p."bucketStart" + interval '1 day' <= $1::timestamptz - d."dailyRetentionDays" * interval '1 day')
    UNION ALL
    SELECT 1 FROM "ServiceConfiguration" c JOIN "Service" s ON s.id = c."serviceId"
    WHERE s."availabilityPrunedBefore" IS NOT NULL AND c.revision <> s."configRevision"
      AND c."createdAt" <= s."availabilityPrunedBefore"
      AND NOT EXISTS (SELECT 1 FROM "AvailabilityInterval" i WHERE i."configurationId" = c.id)
  ) AS pending`, [asOf]);
  return pending.rows[0]?.pending === true;
}

async function historyCutoffPending(pool: Pool, olderThan: Date): Promise<boolean> {
  const pending = await pool.query<{ pending: boolean }>(`SELECT EXISTS (
    SELECT 1 FROM "Service" s
    WHERE s."availabilityPrunedBefore" IS NULL OR s."availabilityPrunedBefore" < $1::timestamptz
    UNION ALL
    SELECT 1 FROM "AvailabilityInterval" i JOIN "Service" s ON s.id = i."serviceId"
    WHERE i."endedAt" IS NOT NULL AND i."endedAt" <= $1::timestamptz AND i."endedAt" <= s."availabilityPrunedBefore"
    UNION ALL
    SELECT 1 FROM "PerformanceAggregate" p
    WHERE (p.resolution = 'hour' AND p."bucketStart" + interval '1 hour' <= $1::timestamptz)
      OR (p.resolution = 'day' AND p."bucketStart" + interval '1 day' <= $1::timestamptz)
    UNION ALL
    SELECT 1 FROM "ServiceConfiguration" c JOIN "Service" s ON s.id = c."serviceId"
    WHERE s."availabilityPrunedBefore" IS NOT NULL AND c.revision <> s."configRevision"
      AND c."createdAt" <= s."availabilityPrunedBefore" AND c."createdAt" <= $1::timestamptz
      AND NOT EXISTS (SELECT 1 FROM "AvailabilityInterval" i WHERE i."configurationId" = c.id)
  ) AS pending`, [olderThan]);
  return pending.rows[0]?.pending === true;
}

async function historyPrune(ctx: JobContext): Promise<Record<string, unknown>> {
  const { batchSize, olderThan } = historyPrunePayload(ctx.payload);
  const cutoff = olderThan ? new Date(olderThan) : undefined;
  const pool = ctx.database;
  if (!pool) throw new Error('History pruning requires an injected database pool.');
  const asOf = new Date();
  const pendingWork = () => cutoff ? historyCutoffPending(pool, cutoff) : historyRetentionPending(pool,asOf);
  let deleted = 0;
  let watermarksAdvanced = 0;
  let idle = 0;
  while (!(await ctx.isCancelled())) {
    const batch = await pruneHistoryBatch(pool, batchSize, cutoff, asOf);
    deleted += batch.deleted;
    watermarksAdvanced += batch.watermarksAdvanced;
    const pending = await pendingWork();
    await ctx.updateProgress({ processedItems: deleted, progressPct: pending ? 0 : 100 });
    if (!pending) return { deleted, watermarksAdvanced, pending: false };
    if (batch.deleted === 0 && batch.watermarksAdvanced === 0) {
      idle += 1;
      if (idle >= 40) {
        await ctx.updateProgress({ processedItems: deleted, progressPct: deleted > 0 ? 99 : 0 });
        return { deleted, watermarksAdvanced, pending: true };
      }
      await sleep(500);
    } else idle = 0;
  }
  return { deleted, watermarksAdvanced, pending: await pendingWork(), cancelled: true };
}

async function clearScreenshots(ctx: JobContext): Promise<Record<string, unknown>> {
  const scope = screenshotClearPayload(ctx.payload);
  const totalRows = await ctx.prisma.$queryRaw<Array<{ total: number }>>`
    SELECT count(*)::int AS total FROM "Service"
    WHERE (${scope.dashboardId}::uuid IS NULL OR "dashboardId" = ${scope.dashboardId}::uuid)
      AND (${scope.serviceId}::uuid IS NULL OR id = ${scope.serviceId}::uuid)
      AND ("httpScreenshot" IS NOT NULL OR "httpScreenshotPreview" IS NOT NULL
        OR "failureScreenshot" IS NOT NULL OR "failureScreenshotPreview" IS NOT NULL)`;
  const total = totalRows[0]?.total ?? 0;
  let cleared = 0;
  let lockedPasses = 0;
  await ctx.updateProgress({ processedItems: 0, totalItems: total, progressPct: total === 0 ? 100 : 0 });
  while (!(await ctx.isCancelled())) {
    const removed = await ctx.prisma.$executeRaw`
      WITH targets AS (
        SELECT id FROM "Service"
        WHERE (${scope.dashboardId}::uuid IS NULL OR "dashboardId" = ${scope.dashboardId}::uuid)
          AND (${scope.serviceId}::uuid IS NULL OR id = ${scope.serviceId}::uuid)
          AND ("httpScreenshot" IS NOT NULL OR "httpScreenshotPreview" IS NOT NULL
            OR "failureScreenshot" IS NOT NULL OR "failureScreenshotPreview" IS NOT NULL)
        ORDER BY id
        LIMIT 100
        FOR UPDATE SKIP LOCKED
      )
      UPDATE "Service" AS service
      SET "httpScreenshot" = NULL, "httpScreenshotHash" = NULL, "httpScreenshotPreview" = NULL,
        "failureScreenshot" = NULL, "failureScreenshotHash" = NULL, "failureScreenshotPreview" = NULL,
        "failureScreenshotAt" = NULL, "failureScreenshotIncidentId" = NULL, "screenshotCapturedAt" = NULL, "screenshotLastError" = NULL
      FROM targets WHERE service.id = targets.id`;
    if (removed > 0) {
      lockedPasses = 0;
      cleared += removed;
      await ctx.updateProgress({ processedItems: cleared, totalItems: total, progressPct: total === 0 ? 100 : Math.min(99, Math.round((cleared / total) * 100)) });
      continue;
    }
    const remaining = await ctx.prisma.$queryRaw<Array<{ total: number }>>`
      SELECT count(*)::int AS total FROM "Service"
      WHERE (${scope.dashboardId}::uuid IS NULL OR "dashboardId" = ${scope.dashboardId}::uuid)
        AND (${scope.serviceId}::uuid IS NULL OR id = ${scope.serviceId}::uuid)
        AND ("httpScreenshot" IS NOT NULL OR "httpScreenshotPreview" IS NOT NULL
          OR "failureScreenshot" IS NOT NULL OR "failureScreenshotPreview" IS NOT NULL)`;
    if ((remaining[0]?.total ?? 0) === 0) break;
    lockedPasses += 1;
    if (lockedPasses >= 10) return { cleared, total, pending: true, cancelled: false };
    await sleep(200);
  }
  return { cleared, total, pending: false, cancelled: await ctx.isCancelled() };
}

async function pruneServerJobs(ctx: JobContext): Promise<Record<string, unknown>> {
  const options = serverJobsPrunePayload(ctx.payload);
  let deleted = 0;
  const cap = options.limit === 0 ? Number.POSITIVE_INFINITY : options.limit;
  while (deleted < cap && !(await ctx.isCancelled())) {
    const remaining = options.limit === 0 ? 0 : options.limit - deleted;
    const removed = await deleteTerminalServerJobs(ctx.prisma, { ...options, limit: remaining, exceptId: ctx.jobId });
    if (removed === 0) break;
    deleted += removed;
    await ctx.updateProgress({ processedItems: deleted, progressPct: options.limit > 0 ? Math.min(99, Math.round((deleted / options.limit) * 100)) : 0 });
  }
  return { deleted, cancelled: await ctx.isCancelled() };
}

export function registerBuiltinJobs(): void {
  registerJobType({ jobType:'alert.deliver',internal:true,name:'Deliver alert',description:'Deliver one durable incident notification.',handler:deliverAlertJob });
  registerJobType({
    jobType: 'history.prune',
    name: 'Prune history',
    description: 'Delete availability history, aggregates, and unused configurations past each dashboard retention setting, or older than an optional cutoff.',
    defaultPayload: { batchSize: 1000 },
    handler: historyPrune,
  });
  registerJobType({
    jobType: 'screenshots.clear',
    name: 'Clear screenshots',
    description: 'Remove stored live and failure screenshot bytes for all services, one dashboard, or one service.',
    defaultPayload: { scope: 'all' },
    handler: clearScreenshots,
  });
  registerJobType({
    jobType: 'server_jobs.prune',
    name: 'Prune job history',
    description: 'Delete completed, failed, or cancelled job rows.',
    defaultPayload: { statuses: ['completed', 'failed', 'cancelled'], order: 'oldest', limit: 0 },
    handler: pruneServerJobs,
  });
}
