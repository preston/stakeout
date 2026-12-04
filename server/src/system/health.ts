import type { PrismaClient } from '@prisma/client';
import type { WorkerHealthDetails } from '@stakeout/core';

export async function workerHealth(prisma: PrismaClient, now = new Date(), instanceId?: string): Promise<WorkerHealthDetails> {
  const [workers, readyWorker] = await Promise.all([prisma.workerRuntime.findMany({
    where: instanceId ? { id: instanceId } : { stoppedAt: null, heartbeatAt: { gt: new Date(now.getTime() - 24 * 3600_000) } },
    orderBy: { heartbeatAt: 'desc' }, take: 200,
  }), prisma.workerRuntime.findFirst({ where: {
    ...(instanceId ? { id: instanceId } : {}), stoppedAt: null,
    heartbeatAt: { gte: new Date(now.getTime() - 30_000) },
    schedulerSucceededAt: { gte: new Date(now.getTime() - 180_000) },
    monitoringSchedulerSucceededAt: { gte: new Date(now.getTime() - 180_000) },
  }, select: { id: true } })]);
  const healthy = (worker: typeof workers[number]) => !worker.stoppedAt && now.getTime() - worker.heartbeatAt.getTime() <= 30_000
    && !!worker.schedulerSucceededAt && now.getTime() - worker.schedulerSucceededAt.getTime() <= 180_000
    && !!worker.monitoringSchedulerSucceededAt && now.getTime() - worker.monitoringSchedulerSucceededAt.getTime() <= 180_000;
  const [overdue] = await prisma.$queryRaw<Array<{count: number; oldestDueAt: Date | null}>>`
    SELECT count(*)::int AS count, min(coalesce(s."checkedAt" AT TIME ZONE 'UTC',s."historyStartedAt")
      + greatest(d."checkIntervalSeconds" * 3,60) * interval '1 second') AS "oldestDueAt"
    FROM "Service" s JOIN "Dashboard" d ON d.id=s."dashboardId"
    WHERE d."monitoringEnabled" AND (s.http IS TRUE OR s.https IS TRUE)
      AND coalesce(s."checkedAt" AT TIME ZONE 'UTC',s."historyStartedAt")
        + greatest(d."checkIntervalSeconds" * 3,60) * interval '1 second' < ${now}`;
  const reasons: string[] = [];
  if (!readyWorker) reasons.push('No worker has a fresh heartbeat and scheduler checkpoints.');
  if ((overdue?.count ?? 0) > 0) reasons.push('Availability observations are overdue.');
  return { status: reasons.length ? 'unhealthy' : 'ok', generatedAt: now.toISOString(),
    workers: workers.map(worker => ({...worker, heartbeatAt: worker.heartbeatAt.toISOString(),
      schedulerSucceededAt: worker.schedulerSucceededAt?.toISOString() ?? null,
      monitoringSchedulerSucceededAt: worker.monitoringSchedulerSucceededAt?.toISOString() ?? null,
      startedAt: worker.startedAt.toISOString(), stoppedAt: worker.stoppedAt?.toISOString() ?? null, healthy: healthy(worker)})),
    overdueChecks: {count: overdue?.count ?? 0, oldestDueAt: overdue?.oldestDueAt?.toISOString() ?? null}, reasons };
}
