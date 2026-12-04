// Author: Preston Lee

import type { PrismaClient } from '@prisma/client';

const COUNTED = ['AvailabilityInterval', 'PerformanceAggregate', 'ServiceConfiguration', 'Service', 'Dashboard', 'ServiceCheckJob', 'ServerJob', 'JobSchedule', 'Session', 'User', 'AlertDestination'] as const;

export type MaintenanceReport = import('@stakeout/core').MaintenanceReportDto;

export async function maintenanceReport(prisma: PrismaClient): Promise<MaintenanceReport> {
  const [tables, counts, screenshots, dashboards, checkQueue, jobCounts, oldest] = await Promise.all([
    prisma.$queryRaw<Array<{ name: string; bytes: number; estimatedRows: number }>>`
      SELECT c.relname AS name, pg_total_relation_size(c.oid)::float8 AS bytes, GREATEST(c.reltuples, 0)::float8 AS "estimatedRows"
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname <> '_prisma_migrations'
      ORDER BY pg_total_relation_size(c.oid) DESC, c.relname`,
    prisma.$queryRaw<Array<Record<string, number>>>`
      SELECT
        (SELECT count(*)::int FROM "AvailabilityInterval") AS "AvailabilityInterval",
        (SELECT count(*)::int FROM "PerformanceAggregate") AS "PerformanceAggregate",
        (SELECT count(*)::int FROM "ServiceConfiguration") AS "ServiceConfiguration",
        (SELECT count(*)::int FROM "Service") AS "Service",
        (SELECT count(*)::int FROM "Dashboard") AS "Dashboard",
        (SELECT count(*)::int FROM "ServiceCheckJob") AS "ServiceCheckJob",
        (SELECT count(*)::int FROM "ServerJob") AS "ServerJob",
        (SELECT count(*)::int FROM "JobSchedule") AS "JobSchedule",
        (SELECT count(*)::int FROM "Session") AS "Session",
        (SELECT count(*)::int FROM "User") AS "User",
        (SELECT count(*)::int FROM "AlertDestination") AS "AlertDestination"`,
    prisma.$queryRaw<Array<MaintenanceReport['screenshots']>>`
      SELECT
        count(*) FILTER (WHERE "httpScreenshot" IS NOT NULL OR "httpScreenshotPreview" IS NOT NULL
          OR "failureScreenshot" IS NOT NULL OR "failureScreenshotPreview" IS NOT NULL)::int AS "servicesWithScreenshots",
        coalesce(sum(octet_length("httpScreenshot")), 0)::float8 AS "httpBytes",
        coalesce(sum(octet_length("httpScreenshotPreview")), 0)::float8 AS "previewBytes",
        coalesce(sum(octet_length("failureScreenshot")), 0)::float8 AS "failureBytes",
        coalesce(sum(octet_length("failureScreenshotPreview")), 0)::float8 AS "failurePreviewBytes",
        coalesce(sum(coalesce(octet_length("httpScreenshot"), 0) + coalesce(octet_length("httpScreenshotPreview"), 0)
          + coalesce(octet_length("failureScreenshot"), 0) + coalesce(octet_length("failureScreenshotPreview"), 0)), 0)::float8 AS "totalBytes"
      FROM "Service"`,
    prisma.$queryRaw<MaintenanceReport['dashboards']>`
      SELECT d.id, d.name,
        d."hourlyRetentionDays", d."dailyRetentionDays", d."availabilityRetentionDays",
        (SELECT count(*)::int FROM "Service" s WHERE s."dashboardId" = d.id) AS services,
        (SELECT count(*)::int FROM "AvailabilityInterval" i JOIN "Service" s ON s.id = i."serviceId"
          WHERE s."dashboardId" = d.id AND i."endedAt" IS NOT NULL) AS "closedIntervals",
        (SELECT count(*)::int FROM "PerformanceAggregate" p JOIN "Service" s ON s.id = p."serviceId"
          WHERE s."dashboardId" = d.id) AS aggregates,
        EXISTS (
          SELECT 1 FROM "Service" s WHERE s."dashboardId" = d.id AND d."availabilityRetentionDays" IS NOT NULL
            AND (s."availabilityPrunedBefore" IS NULL
              OR s."availabilityPrunedBefore" < now() - d."availabilityRetentionDays" * interval '1 day')
        ) AS "pruneLagging"
      FROM "Dashboard" d
      ORDER BY d.name NULLS LAST, d.id`,
    prisma.$queryRaw<MaintenanceReport['checkQueue']>`
      SELECT kind, status, count(*)::int AS count FROM "ServiceCheckJob" GROUP BY kind, status ORDER BY kind, status`,
    prisma.$queryRaw<Array<{ status: string; count: number }>>`SELECT status, count(*)::int AS count FROM "ServerJob" GROUP BY status`,
    prisma.serverJob.findFirst({ where: { status: 'running' }, orderBy: { startedAt: 'asc' }, select: { startedAt: true } }),
  ]);
  const exact = counts[0] ?? {};
  const shots = screenshots[0] ?? { servicesWithScreenshots: 0, httpBytes: 0, previewBytes: 0, failureBytes: 0, failurePreviewBytes: 0, totalBytes: 0 };
  const byStatus: Record<string, number> = { pending: 0, running: 0, completed: 0, failed: 0, cancelled: 0 };
  for (const row of jobCounts) byStatus[row.status] = row.count;
  return {
    generatedAt: new Date().toISOString(),
    tables: tables.map(table => ({
      name: table.name,
      bytes: Math.round(table.bytes),
      estimatedRows: Math.round(table.estimatedRows),
      rows: (COUNTED as readonly string[]).includes(table.name) ? Number(exact[table.name] ?? 0) : null,
    })),
    screenshots: {
      servicesWithScreenshots: Number(shots.servicesWithScreenshots),
      httpBytes: Math.round(shots.httpBytes), previewBytes: Math.round(shots.previewBytes),
      failureBytes: Math.round(shots.failureBytes), failurePreviewBytes: Math.round(shots.failurePreviewBytes),
      totalBytes: Math.round(shots.totalBytes),
    },
    dashboards,
    checkQueue,
    serverJobs: { byStatus, oldestRunningStartedAt: oldest?.startedAt?.toISOString() ?? null },
  };
}
