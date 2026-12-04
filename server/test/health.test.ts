import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { SessionDto } from '@stakeout/core';
import { bootstrapDatabase } from '../src/bootstrap.ts';
import { createPrisma } from '../src/db/prisma.ts';
import { workerHealth } from '../src/system/health.ts';
import { bootstrapUser } from '../src/auth/accounts.ts';
import { createApp } from '../src/app.ts';
import { withPostgres } from './postgres.ts';

test('worker health checks heartbeat and both scheduler checkpoints independently of idle work', { timeout: 180_000 }, async () => {
  await withPostgres(async url => {
    await bootstrapDatabase(url); const prisma = createPrisma(url);
    const now = new Date('2026-12-03T10:00:00Z'); const ago = (ms: number) => new Date(now.getTime() - ms);
    try {
      assert.equal((await workerHealth(prisma, now)).status, 'unhealthy');
      const worker = await prisma.workerRuntime.create({ data: { id: randomUUID(), hostname: 'local-worker', pid: 123,
        startedAt: ago(120000), heartbeatAt: now, schedulerSucceededAt: now, monitoringSchedulerSucceededAt: now } });
      assert.equal((await workerHealth(prisma, now)).status, 'ok', 'an idle worker needs no queued jobs to be healthy');
      for (const patch of [{ heartbeatAt: ago(30001) }, { schedulerSucceededAt: ago(180001) }, { monitoringSchedulerSucceededAt: ago(180001) }, { schedulerSucceededAt: null }, { stoppedAt: now }]) {
        await prisma.workerRuntime.update({ where: { id: worker.id }, data: { heartbeatAt: now, schedulerSucceededAt: now, monitoringSchedulerSucceededAt: now, stoppedAt: null, ...patch } });
        assert.equal((await workerHealth(prisma, now, worker.id)).status, 'unhealthy');
      }
      await prisma.workerRuntime.update({ where: { id: worker.id }, data: { stoppedAt: null, heartbeatAt: ago(30000), schedulerSucceededAt: ago(180000), monitoringSchedulerSucceededAt: ago(180000) } });
      assert.equal((await workerHealth(prisma, now, worker.id)).status, 'ok', 'threshold boundaries are inclusive');
      assert.equal((await workerHealth(prisma, now, randomUUID())).status, 'unhealthy', 'a different healthy instance cannot conceal a missing instance');
      await prisma.workerRuntime.createMany({ data: Array.from({ length: 201 }, () => ({ id: randomUUID(), hostname: 'crashed-start', pid: 124,
        startedAt: now, heartbeatAt: now, schedulerSucceededAt: null, monitoringSchedulerSucceededAt: null })) });
      const capped = await workerHealth(prisma, now);
      assert.equal(capped.workers.length, 200); assert.equal(capped.workers.some(item => item.healthy), false);
      assert.equal(capped.status, 'ok', 'diagnostic row limits must not exclude a healthy older worker from readiness');
    } finally { await prisma.$disconnect(); }
  });
});

test('worker health reports overdue configured observations with interval grace and ignores paused or unconfigured services', { timeout: 180_000 }, async () => {
  await withPostgres(async url => {
    await bootstrapDatabase(url); const prisma = createPrisma(url);
    const now = new Date('2026-12-03T10:00:00Z'); const ago = (ms: number) => new Date(now.getTime() - ms);
    try {
      await prisma.workerRuntime.create({ data: { id: randomUUID(), hostname: 'local-worker', pid: 123, heartbeatAt: now, schedulerSucceededAt: now, monitoringSchedulerSucceededAt: now } });
      const dashboard = await prisma.dashboard.create({ data: { name: 'Enabled', checkIntervalSeconds: 10, createdAt: now, updatedAt: now } });
      const paused = await prisma.dashboard.create({ data: { name: 'Paused', monitoringEnabled: false, createdAt: now, updatedAt: now } });
      const longInterval = await prisma.dashboard.create({ data: { name: 'Long interval', checkIntervalSeconds: 120, createdAt: now, updatedAt: now } });
      const create = (name: string, dashboardId: string | null, checkedAt: Date | null, extra = {}) => prisma.service.create({ data: {
        name, dashboardId, host: 'localhost', http: true, https: false, createdAt: ago(86400000), updatedAt: now, checkedAt, historyStartedAt: ago(60001), ...extra,
      } });
      await create('Paused is ignored', paused.id, ago(86400000));
      await create('No protocols is ignored', dashboard.id, ago(86400000), { http: false, https: false });
      await create('No dashboard is ignored', null, ago(86400000));
      await create('Minimum grace boundary', dashboard.id, ago(60000));
      await create('Three intervals grace boundary', longInterval.id, ago(360000));
      assert.equal((await workerHealth(prisma, now)).status, 'ok');
      const overdue = await create('Overdue minimum grace', dashboard.id, ago(60001));
      const unobserved = await create('Never observed', dashboard.id, null);
      const health = await workerHealth(prisma, now);
      assert.equal(health.status, 'unhealthy'); assert.equal(health.overdueChecks.count, 2);
      assert.equal(health.overdueChecks.oldestDueAt, ago(1).toISOString());
      assert.ok(health.reasons.includes('Availability observations are overdue.'));
      await prisma.service.updateMany({ where: { id: { in: [overdue.id, unobserved.id] } }, data: { checkedAt: now } });
      assert.equal((await workerHealth(prisma, now)).status, 'ok');
    } finally { await prisma.$disconnect(); }
  });
});

test('minimal worker readiness is public, operational details are privileged and API health remains independent', { timeout: 180_000 }, async () => {
  await withPostgres(async url => {
    await bootstrapDatabase(url); const prisma = createPrisma(url); const origin = 'http://localhost:4200';
    await bootstrapUser(prisma, { bootstrapUsername: 'admin', bootstrapPassword: 'initial-password-123' });
    const server = createApp({ prisma, config: { production: false, corsOrigin: origin, trustProxy: false } }).listen(0, '127.0.0.1');
    await once(server, 'listening'); const address = server.address(); assert.ok(address && typeof address !== 'string'); const base = `http://127.0.0.1:${address.port}`;
    try {
      const worker = await fetch(`${base}/health/worker`); assert.equal(worker.status, 503); assert.equal(worker.headers.get('cache-control'), 'no-store'); assert.deepEqual(await worker.json(), { status: 'unhealthy' });
      assert.equal((await fetch(`${base}/health`)).status, 200);
      assert.equal((await fetch(`${base}/system/health`)).status, 401);
      const login = await fetch(`${base}/auth/login`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'initial-password-123' }) });
      const session = await login.json() as SessionDto; assert.ok(session.permissions['stakeout.system.manage']); const cookie = login.headers.getSetCookie()[0].split(';')[0];
      const details = await fetch(`${base}/system/health`, { headers: { Cookie: cookie } }); assert.equal(details.status, 200); assert.ok('overdueChecks' in await details.json() as object);
      const now = new Date(); await prisma.workerRuntime.create({ data: { id: randomUUID(), hostname: 'private-worker-host', pid: 123, heartbeatAt: now, schedulerSucceededAt: now, monitoringSchedulerSucceededAt: now } });
      const healthy = await fetch(`${base}/health/worker`); assert.equal(healthy.status, 200); assert.deepEqual(await healthy.json(), { status: 'ok' });
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await prisma.$disconnect(); }
  });
});
