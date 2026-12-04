// Author: Preston Lee

import { randomUUID } from 'node:crypto';
import { Router, type Request } from 'express';
import type { JobSchedule, Prisma, PrismaClient, ServerJob } from '@prisma/client';
import { STAKEOUT_PRIV_SYSTEM_MANAGE,type ServerJobDto,type JobScheduleDto } from '@stakeout/core';
import { ApiError, notFound, requireUuid, requestRecord } from '../api/errors.ts';
import { requirePrivilege } from '../auth/routes.ts';
import { workerHealth } from './health.ts';
import { maintenanceReport } from './report.ts';
import { initializeServerJobs } from '../server-jobs/index.ts';
import { asRecord, assertJobPayload, historyPrunePayload, screenshotClearPayload } from '../server-jobs/payloads.ts';
import { cancelServerJob, enqueueJob } from '../server-jobs/queue.ts';
import { getJobType, listJobTypes } from '../server-jobs/registry.ts';
import { computeNextRunAt, formatScheduleTiming, parseScheduleTiming, type ScheduleTiming } from '../server-jobs/scheduleTiming.ts';

function actor(request: Request): string {
  const id = request.stakeoutSession?.userId;
  if (!id) throw new ApiError(401, { message: 'Sign in to continue.' });
  return id;
}

function invalid(error: unknown): never {
  throw new ApiError(422, { message: error instanceof Error ? error.message : 'Invalid request.' });
}

function jobDto(job: ServerJob):ServerJobDto {
  return {
    id: job.id, jobType: job.jobType, status: job.status, progressPct: job.progressPct,
    totalItems: job.totalItems, processedItems: job.processedItems, currentStep: job.currentStep, totalSteps: job.totalSteps,
    payload: asRecord(job.payloadJson), result: job.resultJson ? asRecord(job.resultJson) : null, errorMessage: job.errorMessage,
    availableAt: job.availableAt.toISOString(), attempt: job.attempt, maxAttempts: job.maxAttempts, priority: job.priority,
    lockedBy: job.lockedBy, startedAt: job.startedAt?.toISOString() ?? null, completedAt: job.completedAt?.toISOString() ?? null,
    createdAt: job.createdAt.toISOString(), updatedAt: job.updatedAt.toISOString(), createdByUserId: job.createdByUserId, scheduleId: job.scheduleId,
  };
}

function scheduleDto(schedule: JobSchedule):JobScheduleDto {
  const timing: ScheduleTiming = { frequency: schedule.frequency as ScheduleTiming['frequency'], minuteOfHour: schedule.minuteOfHour, hourOfDay: schedule.hourOfDay };
  return {
    id: schedule.id, name: schedule.name, description: schedule.description, jobType: schedule.jobType,
    payload: asRecord(schedule.payloadJson), frequency: timing.frequency, minuteOfHour: schedule.minuteOfHour, hourOfDay: schedule.hourOfDay,
    summary: formatScheduleTiming(timing), enabled: schedule.enabled,
    nextRunAt: schedule.nextRunAt?.toISOString() ?? null, lastRunAt: schedule.lastRunAt?.toISOString() ?? null,
    createdAt: schedule.createdAt.toISOString(), updatedAt: schedule.updatedAt.toISOString(),
  };
}

function knownType(jobType: unknown): string {
  if (typeof jobType !== 'string' || !getJobType(jobType) || getJobType(jobType)?.internal) throw new ApiError(422, { jobType: ['Unknown job type.'] });
  return jobType;
}

function scheduleInput(body: Record<string, unknown>, current?: JobSchedule): { name: string; description: string | null; jobType: string; payload: Record<string, unknown>; timing: ScheduleTiming; enabled: boolean } {
  const nameValue = body['name'] === undefined ? current?.name : body['name'];
  const name = typeof nameValue === 'string' ? nameValue.trim() : '';
  if (!name || name.length > 200) throw new ApiError(422, { name: ['Use 1 to 200 characters.'] });
  const descriptionValue = body['description'] === undefined ? current?.description ?? null : body['description'];
  if (descriptionValue !== null && typeof descriptionValue !== 'string') throw new ApiError(422, { description: ['Use text or null.'] });
  const jobType = knownType(body['jobType'] === undefined ? current?.jobType : body['jobType']);
  const payload = body['payload'] === undefined ? current?.payloadJson ?? {} : body['payload'];
  let normalized: Record<string, unknown>;
  try { normalized = assertJobPayload(jobType, payload); }
  catch (error) { invalid(error); }
  let timing: ScheduleTiming;
  try {
    timing = parseScheduleTiming(body, current ? { frequency: current.frequency as ScheduleTiming['frequency'], minuteOfHour: current.minuteOfHour, hourOfDay: current.hourOfDay } : undefined);
  } catch (error) { invalid(error); }
  const enabled = body['enabled'] === undefined ? current?.enabled ?? true : body['enabled'];
  if (typeof enabled !== 'boolean') throw new ApiError(422, { enabled: ['Use a boolean.'] });
  return { name, description: descriptionValue, jobType, payload: normalized, timing, enabled };
}

export function systemRouter(prisma: PrismaClient) {
  initializeServerJobs();
  const router = Router();
  router.use('/system', requirePrivilege(STAKEOUT_PRIV_SYSTEM_MANAGE), (_request, response, next) => {
    response.set('Cache-Control', 'no-store');
    next();
  });

  router.get('/system/health', async (_request, response) => { response.json(await workerHealth(prisma)); });

  router.get('/system/maintenance/report', async (_request, response) => {
    response.json(await maintenanceReport(prisma));
  });

  router.post('/system/maintenance/actions/prune-history', async (request, response) => {
    let payload: ReturnType<typeof historyPrunePayload>;
    try { payload = historyPrunePayload(request.body ?? {}); }
    catch (error) { invalid(error); }
    const job = await enqueueJob(prisma, 'history.prune', payload, { createdByUserId: actor(request), idempotencyKey: `history.prune:manual:${randomUUID()}` });
    response.status(202).json({ job: jobDto(await prisma.serverJob.findUniqueOrThrow({ where: { id: job.id } })) });
  });

  router.post('/system/maintenance/actions/clear-screenshots', async (request, response) => {
    let payload: ReturnType<typeof screenshotClearPayload>;
    try { payload = screenshotClearPayload(requestRecord(request.body)); }
    catch (error) { invalid(error); }
    if (payload.dashboardId && !await prisma.dashboard.findUnique({ where: { id: payload.dashboardId }, select: { id: true } })) notFound();
    if (payload.serviceId && !await prisma.service.findUnique({ where: { id: payload.serviceId }, select: { id: true } })) notFound();
    const scopeKey = payload.serviceId ?? payload.dashboardId ?? 'all';
    const job = await enqueueJob(prisma, 'screenshots.clear', payload, { createdByUserId: actor(request), idempotencyKey: `screenshots.clear:${scopeKey}:${randomUUID()}` });
    response.status(202).json({ job: jobDto(await prisma.serverJob.findUniqueOrThrow({ where: { id: job.id } })) });
  });

  router.get('/system/jobs', async (request, response) => {
    const status = typeof request.query['status'] === 'string' ? request.query['status'] : undefined;
    const jobType = typeof request.query['jobType'] === 'string' ? request.query['jobType'] : undefined;
    const limit = Math.min(200, Math.max(1, Number(request.query['limit'] ?? 50) || 50));
    const where: Prisma.ServerJobWhereInput = { ...(status ? { status } : {}), ...(jobType ? { jobType } : {}) };
    const [jobs, grouped] = await Promise.all([
      prisma.serverJob.findMany({ where, orderBy: { createdAt: 'desc' }, take: limit }),
      prisma.serverJob.groupBy({ by: ['status'], _count: { _all: true } }),
    ]);
    const stats = { pending: 0, running: 0, completed: 0, failed: 0, cancelled: 0 };
    for (const row of grouped) if (row.status in stats) stats[row.status as keyof typeof stats] = row._count._all;
    response.json({
      jobs: jobs.map(jobDto), stats,
      availableTypes: listJobTypes().map(type => ({ jobType: type.jobType, name: type.name, description: type.description, defaultPayload: type.defaultPayload ?? {} })),
    });
  });

  router.post('/system/jobs/trigger', async (request, response) => {
    const body = requestRecord(request.body);
    const jobType = knownType(body['jobType']);
    const supplied = body['payload'] === undefined ? { ...(getJobType(jobType)?.defaultPayload ?? {}) } : body['payload'];
    let payload: Record<string, unknown>;
    try { payload = assertJobPayload(jobType, supplied); }
    catch (error) { invalid(error); }
    const idempotencyKey = body['idempotencyKey'] === undefined ? undefined : body['idempotencyKey'];
    if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !idempotencyKey || idempotencyKey.length > 200)) {
      throw new ApiError(422, { idempotencyKey: ['Use 1 to 200 characters.'] });
    }
    const job = await enqueueJob(prisma, jobType, payload, { createdByUserId: actor(request), idempotencyKey });
    response.status(202).json({ job: jobDto(await prisma.serverJob.findUniqueOrThrow({ where: { id: job.id } })), created: job.created });
  });

  router.post('/system/jobs/prune', async (request, response) => {
    let payload: Record<string, unknown>;
    try { payload = assertJobPayload('server_jobs.prune', request.body ?? {}); }
    catch (error) { invalid(error); }
    const job = await enqueueJob(prisma, 'server_jobs.prune', payload, {
      createdByUserId: actor(request), idempotencyKey: `server_jobs.prune:manual:${randomUUID()}`,
    });
    response.status(202).json({ job: jobDto(await prisma.serverJob.findUniqueOrThrow({ where: { id: job.id } })) });
  });

  router.get('/system/jobs/:id', async (request, response) => {
    const job = await prisma.serverJob.findUnique({ where: { id: requireUuid(String(request.params['id'])) } });
    if (!job) notFound();
    response.json(jobDto(job));
  });

  router.post('/system/jobs/:id/cancel', async (request, response) => {
    const id = requireUuid(String(request.params['id']));
    const job = await cancelServerJob(prisma, id);
    if (!job) notFound();
    response.json(jobDto(job));
  });

  router.get('/system/job-schedules', async (_request, response) => {
    const schedules = await prisma.jobSchedule.findMany({ orderBy: { name: 'asc' } });
    response.json(schedules.map(scheduleDto));
  });

  router.post('/system/job-schedules', async (request, response) => {
    const input = scheduleInput(requestRecord(request.body));
    const schedule = await prisma.jobSchedule.create({
      data: {
        name: input.name, description: input.description, jobType: input.jobType, payloadJson: input.payload as Prisma.InputJsonValue,
        frequency: input.timing.frequency, minuteOfHour: input.timing.minuteOfHour, hourOfDay: input.timing.hourOfDay,
        enabled: input.enabled, nextRunAt: computeNextRunAt(input.timing), createdByUserId: actor(request),
      },
    });
    response.status(201).json(scheduleDto(schedule));
  });

  router.patch('/system/job-schedules/:id', async (request, response) => {
    const id = requireUuid(String(request.params['id']));
    const current = await prisma.jobSchedule.findUnique({ where: { id } });
    if (!current) notFound();
    const input = scheduleInput(requestRecord(request.body), current);
    const timingChanged = input.timing.frequency !== current.frequency || input.timing.minuteOfHour !== current.minuteOfHour || input.timing.hourOfDay !== current.hourOfDay;
    const schedule = await prisma.jobSchedule.update({
      where: { id },
      data: {
        name: input.name, description: input.description, jobType: input.jobType, payloadJson: input.payload as Prisma.InputJsonValue,
        frequency: input.timing.frequency, minuteOfHour: input.timing.minuteOfHour, hourOfDay: input.timing.hourOfDay,
        enabled: input.enabled, ...(timingChanged ? { nextRunAt: computeNextRunAt(input.timing) } : {}),
      },
    });
    response.json(scheduleDto(schedule));
  });

  router.delete('/system/job-schedules/:id', async (request, response) => {
    const id = requireUuid(String(request.params['id']));
    const current = await prisma.jobSchedule.findUnique({ where: { id }, select: { id: true } });
    if (!current) notFound();
    await prisma.jobSchedule.delete({ where: { id } });
    response.status(204).end();
  });

  router.post('/system/job-schedules/:id/run-now', async (request, response) => {
    const id = requireUuid(String(request.params['id']));
    const schedule = await prisma.jobSchedule.findUnique({ where: { id } });
    if (!schedule) notFound();
    knownType(schedule.jobType);
    let payload: Record<string, unknown>;
    try { payload = assertJobPayload(schedule.jobType, schedule.payloadJson); }
    catch (error) { invalid(error); }
    const job = await enqueueJob(prisma, schedule.jobType, payload, {
      scheduleId: schedule.id, createdByUserId: actor(request), idempotencyKey: `manual-${randomUUID()}`,
    });
    response.status(202).json({ job: jobDto(await prisma.serverJob.findUniqueOrThrow({ where: { id: job.id } })) });
  });

  return router;
}
