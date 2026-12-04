// Author: Preston Lee

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { SessionDto } from '@stakeout/core';
import { createApp } from '../src/app.ts';
import { bootstrapDatabase } from '../src/bootstrap.ts';
import { bootstrapUser } from '../src/auth/accounts.ts';
import { createPrisma } from '../src/db/prisma.ts';
import { closeJobDatabase, configureJobDatabase, jobDatabase } from '../src/jobs/queue.ts';
import { executeServerJob } from '../src/server-jobs/executor.ts';
import { initializeServerJobs } from '../src/server-jobs/index.ts';
import { claimNextServerJob, enqueueJob, requeueStaleServerJobs } from '../src/server-jobs/queue.ts';
import { registerJobType } from '../src/server-jobs/registry.ts';
import { runSchedulerTick } from '../src/server-jobs/scheduler.ts';
import { JobCancelledError } from '../src/server-jobs/types.ts';
import { computeNextRunAt, scheduleBucketKey } from '../src/server-jobs/scheduleTiming.ts';
import { withPostgres } from './postgres.ts';

const password = 'initial-password-123';
const origin = 'http://localhost:4200';

test('schedule timing stays in UTC buckets', () => {
  const from = new Date('2026-06-01T15:04:30Z');
  assert.equal(computeNextRunAt({ frequency: 'daily', hourOfDay: 2, minuteOfHour: 0 }, from).toISOString(), '2026-06-02T02:00:00.000Z');
  assert.equal(computeNextRunAt({ frequency: 'hourly', hourOfDay: 0, minuteOfHour: 15 }, from).toISOString(), '2026-06-01T15:15:00.000Z');
  assert.equal(computeNextRunAt({ frequency: 'every_minute', hourOfDay: 0, minuteOfHour: 0 }, from).toISOString(), '2026-06-01T15:05:00.000Z');
  assert.equal(scheduleBucketKey('sched', 'daily', new Date('2026-06-02T02:00:00Z')), 'sched:2026-06-02');
  assert.equal(scheduleBucketKey('sched', 'hourly', new Date('2026-06-01T16:15:00Z')), 'sched:2026-06-01T16');
});

test('generic jobs retain runs, checks stay off this queue, and maintenance is privileged', { timeout: 180_000 }, async () => {
  await withPostgres(async url => {
    await bootstrapDatabase(url);
    const prisma = createPrisma(url);
    await bootstrapUser(prisma, { bootstrapUsername: 'admin', bootstrapPassword: password });
    configureJobDatabase(url);
    initializeServerJobs();
    registerJobType({
      jobType: 'test.wait', name: 'Wait', description: 'Test helper',
      handler: async ctx => {
        await delay(250);
        if (await ctx.isCancelled()) throw new JobCancelledError();
        return { done: true };
      },
    });
    const now = new Date();
    const dashboard = await prisma.dashboard.create({ data: {
      name: 'Retention', createdAt: now, updatedAt: now, availabilityRetentionDays: 1, hourlyRetentionDays: 1,
    } });
    const service = await prisma.service.create({ data: {
      dashboardId: dashboard.id, name: 'Example', host: 'example.test', createdAt: now, updatedAt: now,
      httpScreenshot: Buffer.from([1, 2, 3, 4]), httpScreenshotHash: 'abcd', httpScreenshotPreview: Buffer.from([9]),
    } });
    const configuration = await prisma.serviceConfiguration.create({ data: {
      serviceId: service.id, revision: 1, host: 'example.test', port: 80, http: true, https: false, httpPath: '/',
    } });
    const old = new Date(Date.now() - 10 * 86_400_000);
    await prisma.availabilityInterval.create({ data: {
      serviceId: service.id, configurationId: configuration.id, startedAt: old, endedAt: new Date(old.getTime() + 60_000),
      state: 'down', checkIntervalSeconds: 60,
    } });
    await prisma.availabilityInterval.create({ data: {
      serviceId: service.id, configurationId: configuration.id, startedAt: now, state: 'up', checkIntervalSeconds: 60,
    } });
    await prisma.performanceAggregate.create({ data: { serviceId: service.id, resolution: 'hour', bucketStart: old } });
    try {
      const [left, right] = await Promise.all([
        enqueueJob(prisma, 'test.wait', { side: 'left' }).then(() => claimNextServerJob(prisma, 'worker-left', 60_000)),
        enqueueJob(prisma, 'test.wait', { side: 'right' }).then(() => claimNextServerJob(prisma, 'worker-right', 60_000)),
      ]);
      assert.ok(left && right);
      assert.notEqual(left.id, right.id);
      await prisma.serverJob.deleteMany({ where: { id: { in: [left.id, right.id] } } });

      const first = await enqueueJob(prisma, 'history.prune', { batchSize: 10 }, { idempotencyKey: 'same-key', priority: 1 });
      const second = await enqueueJob(prisma, 'history.prune', { batchSize: 10 }, { idempotencyKey: 'same-key', priority: 1 });
      assert.equal(second.created, false);
      assert.equal(second.id, first.id);
      assert.equal(await prisma.serverJob.count({ where: { idempotencyKey: 'same-key' } }), 1);

      await enqueueJob(prisma, 'screenshots.clear', { scope: 'service', serviceId: service.id }, { priority: 0 });
      await enqueueJob(prisma, 'test.wait', {}, { priority: 5 });
      const claimed = await claimNextServerJob(prisma, 'worker-a', 60_000);
      assert.ok(claimed);
      assert.equal(claimed.jobType, 'test.wait');
      const other = await claimNextServerJob(prisma, 'worker-b', 60_000);
      assert.equal(other?.jobType, 'history.prune');
      assert.equal((await claimNextServerJob(prisma, 'worker-c', 60_000))?.jobType, 'screenshots.clear');

      const running = executeServerJob(prisma, claimed.id, 'worker-a', { leaseMs: 60_000 });
      await delay(20);
      await prisma.serverJob.updateMany({ where: { id: claimed.id, status: 'running' }, data: { status: 'cancelled', completedAt: new Date(), lockedBy: null, leaseExpiresAt: null } });
      await running;
      assert.equal((await prisma.serverJob.findUniqueOrThrow({ where: { id: claimed.id } })).status, 'cancelled');

      const retry = await enqueueJob(prisma, 'test.wait', {}, { maxAttempts: 3 });
      const retryClaim = await claimNextServerJob(prisma, 'worker-retry', 60_000);
      assert.equal(retryClaim?.id, retry.id);
      await prisma.serverJob.update({ where: { id: retry.id }, data: { leaseExpiresAt: new Date(Date.now() - 1000) } });
      assert.equal(await requeueStaleServerJobs(prisma), 1);
      const retried = await prisma.serverJob.findUniqueOrThrow({ where: { id: retry.id } });
      assert.equal(retried.status, 'pending');
      assert.equal(retried.attempt, 1);
      const terminal = await enqueueJob(prisma, 'test.wait', {}, { maxAttempts: 1 });
      const terminalClaim = await claimNextServerJob(prisma, 'worker-terminal', 60_000);
      assert.equal(terminalClaim?.id, terminal.id);
      await prisma.serverJob.update({ where: { id: terminal.id }, data: { leaseExpiresAt: new Date(Date.now() - 1000) } });
      await requeueStaleServerJobs(prisma);
      const failed = await prisma.serverJob.findUniqueOrThrow({ where: { id: terminal.id } });
      assert.equal(failed.status, 'failed');
      assert.match(failed.errorMessage ?? '', /lease expiry/);

      await prisma.serverJob.deleteMany({ where: { status: { in: ['pending', 'running'] } } });
      const prune = await enqueueJob(prisma, 'history.prune', { batchSize: 100 });
      const pruneClaim = await claimNextServerJob(prisma, 'worker-prune', 60_000);
      assert.equal(pruneClaim?.id, prune.id);
      await executeServerJob(prisma, prune.id, 'worker-prune', { leaseMs: 60_000, database: jobDatabase() });
      const pruned = await prisma.serverJob.findUniqueOrThrow({ where: { id: prune.id } });
      assert.equal(pruned.status, 'completed');
      assert.equal(pruned.progressPct,100);
      assert.deepEqual((pruned.resultJson as {pending:boolean}).pending,false);
      assert.equal((pruned.resultJson as {watermarksAdvanced:number}).watermarksAdvanced,1);
      assert.equal((pruned.resultJson as {deleted:number}).deleted,2);
      await prisma.service.createMany({data:Array.from({length:45},(_,n)=>({dashboardId:dashboard.id,name:`Watermark ${n}`,host:'example.test',createdAt:new Date(),updatedAt:new Date()}))});
      const watermarkJob=await enqueueJob(prisma,'history.prune',{batchSize:1});
      assert.equal((await claimNextServerJob(prisma,'watermark-only'))?.id,watermarkJob.id);
      const watermarkStarted=Date.now();
      await executeServerJob(prisma,watermarkJob.id,'watermark-only',{database:jobDatabase()});
      const watermarked=await prisma.serverJob.findUniqueOrThrow({where:{id:watermarkJob.id}});
      assert.equal(watermarked.status,'completed');assert.equal(watermarked.progressPct,100);
      assert.deepEqual(watermarked.resultJson,{deleted:0,watermarksAdvanced:46,pending:false});
      assert.ok(Date.now()-watermarkStarted<5000,'watermark-only batches count as progress without idle backoff');
      assert.equal(await prisma.availabilityInterval.count({ where: { serviceId: service.id, endedAt: { not: null } } }), 0);
      assert.equal(await prisma.availabilityInterval.count({ where: { serviceId: service.id, endedAt: null } }), 1);
      assert.equal(await prisma.performanceAggregate.count({ where: { serviceId: service.id } }), 0);

      const clear = await enqueueJob(prisma, 'screenshots.clear', { scope: 'service', serviceId: service.id });
      const clearClaim = await claimNextServerJob(prisma, 'worker-clear', 60_000);
      assert.equal(clearClaim?.id, clear.id);
      await executeServerJob(prisma, clear.id, 'worker-clear', { leaseMs: 60_000 });
      const cleared = await prisma.service.findUniqueOrThrow({ where: { id: service.id } });
      assert.equal(cleared.httpScreenshot, null);
      assert.equal(cleared.httpScreenshotHash, null);
      assert.equal(cleared.httpScreenshotPreview, null);

      const finished = await enqueueJob(prisma, 'test.wait', {});
      await prisma.serverJob.update({ where: { id: finished.id }, data: { status: 'completed', completedAt: now } });
      const sweep = await enqueueJob(prisma, 'server_jobs.prune', { statuses: ['completed'], order: 'oldest', limit: 0 });
      const sweepClaim = await claimNextServerJob(prisma, 'worker-sweep', 60_000);
      assert.equal(sweepClaim?.id, sweep.id);
      await executeServerJob(prisma, sweep.id, 'worker-sweep', { leaseMs: 60_000 });
      assert.equal(await prisma.serverJob.count({ where: { id: finished.id } }), 0);
      assert.equal((await prisma.serverJob.findUniqueOrThrow({ where: { id: sweep.id } })).status, 'completed');

      const schedule = await prisma.jobSchedule.create({ data: {
        name: 'Nightly prune', jobType: 'history.prune', payloadJson: { batchSize: 50 }, frequency: 'daily',
        minuteOfHour: 0, hourOfDay: 3, enabled: true, nextRunAt: new Date(Date.now() - 1000),
      } });
      assert.equal(await runSchedulerTick(prisma), 1);
      assert.equal(await runSchedulerTick(prisma), 0);
      assert.equal(await prisma.serverJob.count({ where: { scheduleId: schedule.id } }), 1);
      const updated = await prisma.jobSchedule.findUniqueOrThrow({ where: { id: schedule.id } });
      assert.ok(updated.nextRunAt && updated.nextRunAt.getTime() > Date.now());

      await prisma.service.update({ where: { id: service.id }, data: { failureScreenshot: Buffer.from([7, 7, 7]) } });
      const server = createApp({ prisma, config: { production: false, corsOrigin: origin, trustProxy: false } }).listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const base = `http://127.0.0.1:${address.port}`;
      const request = (path: string, method = 'GET', body?: unknown, handle?: { cookie: string; dto: SessionDto }) => fetch(`${base}${path}`, {
        method, headers: { Accept: 'application/json', Origin: origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(handle ? { Cookie: handle.cookie, 'X-CSRF-Token': handle.dto.csrfToken } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      try {
        assert.equal((await request('/system/maintenance/report')).status, 401);
        const login = await request('/auth/login', 'POST', { username: 'admin', password });
        assert.equal(login.status, 200);
        const admin = { cookie: login.headers.get('set-cookie')!.split(';')[0]!, dto: await login.json() as SessionDto };
        const created = await request('/admin/users', 'POST', { username: 'viewer', displayName: 'Viewer', password }, admin);
        assert.equal(created.status, 201);
        const viewerLogin = await request('/auth/login', 'POST', { username: 'viewer', password });
        const viewer = { cookie: viewerLogin.headers.get('set-cookie')!.split(';')[0]!, dto: await viewerLogin.json() as SessionDto };
        assert.equal((await request('/system/maintenance/report', 'GET', undefined, viewer)).status, 403);
        const report = await request('/system/maintenance/report', 'GET', undefined, admin);
        assert.equal(report.status, 200);
        const body = await report.json() as { tables: Array<{ name: string; rows: number | null }>; screenshots: { totalBytes: number }; serverJobs: { byStatus: Record<string, number> }; checkQueue: unknown[] };
        assert.ok(body.tables.some(table => table.name === 'ServerJob' && (table.rows ?? 0) > 0));
        assert.ok(body.screenshots.totalBytes >= 3);
        assert.ok(body.serverJobs.byStatus);
        assert.ok(Array.isArray(body.checkQueue));
        const queued = await request('/system/maintenance/actions/prune-history', 'POST', { batchSize: 10 }, admin);
        assert.equal(queued.status, 202);
        const queuedBody = await queued.json() as { job: { id: string; jobType: string; status: string } };
        assert.equal(queuedBody.job.jobType, 'history.prune');
        assert.equal(queuedBody.job.status, 'pending');
        assert.equal((await request('/system/jobs/trigger', 'POST', { jobType: 'not.real', payload: {} }, admin)).status, 422);
        const future = new Date(Date.now()+86_400_000).toISOString();
        assert.equal((await request('/system/maintenance/actions/prune-history','POST',{olderThan:future},admin)).status,422);
        assert.equal((await request('/system/job-schedules','POST',{name:'Future cutoff',jobType:'history.prune',payload:{olderThan:future},frequency:'daily',minuteOfHour:0,hourOfDay:1,enabled:true},admin)).status,422);
        const list = await request('/system/jobs', 'GET', undefined, admin);
        assert.equal(list.status, 200);
        const listed = await list.json() as { availableTypes: Array<{ jobType: string }> };
        assert.ok(listed.availableTypes.some(type => type.jobType === 'screenshots.clear'));
        const createdSchedule = await request('/system/job-schedules', 'POST', {
          name: 'Hourly prune', jobType: 'history.prune', payload: { batchSize: 25 },
          frequency: 'hourly', minuteOfHour: 5, hourOfDay: 0, enabled: true,
        }, admin);
        assert.equal(createdSchedule.status, 201, await createdSchedule.clone().text());
        const scheduleBody = await createdSchedule.json() as { id: string; summary: string };
        assert.match(scheduleBody.summary, /Hourly at :05/);
        const ran = await request(`/system/job-schedules/${scheduleBody.id}/run-now`, 'POST', {}, admin);
        assert.equal(ran.status, 202);
        const removed = await request(`/system/job-schedules/${scheduleBody.id}`, 'DELETE', undefined, admin);
        assert.equal(removed.status, 204);
        const rejected = await request('/system/job-schedules', 'POST', {
          name: 'Bad prune', jobType: 'history.prune', payload: [], frequency: 'daily', minuteOfHour: 0, hourOfDay: 1, enabled: true,
        }, admin);
        assert.equal(rejected.status, 422);
      } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    } finally {
      await closeJobDatabase();
      await prisma.$disconnect();
    }
  });
});
