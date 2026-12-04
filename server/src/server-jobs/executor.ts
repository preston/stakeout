// Author: Preston Lee

import type { PrismaClient } from '@prisma/client';
import type { Pool } from 'pg';
import { maintainLease } from '../jobs/lease.ts';
import type { SmtpSettings } from '../config.ts';
import { getJobType } from './registry.ts';
import {
  completeServerJob, failServerJob, failServerJobOrRetry, heartbeatServerJob, isServerJobCancelled,
  parseJobPayload, releaseServerJob, deferServerJob, updateServerJobProgress, DEFAULT_SERVER_JOB_LEASE_MS,
} from './queue.ts';
import { JobCancelledError, JobDeferredError, type JobProgressUpdate } from './types.ts';

export async function executeServerJob(
  prisma: PrismaClient,
  jobId: string,
  workerId: string,
  options: { signal?: AbortSignal; leaseMs?: number; database?: Pool; smtp?: SmtpSettings | null; publicUrl?: string } = {},
): Promise<void> {
  const leaseMs = options.leaseMs ?? DEFAULT_SERVER_JOB_LEASE_MS;
  const job = await prisma.serverJob.findUnique({ where: { id: jobId } });
  if (!job || job.status !== 'running' || job.lockedBy !== workerId) return;
  if (options.signal?.aborted) {
    await releaseServerJob(prisma, jobId, workerId);
    return;
  }
  const definition = getJobType(job.jobType);
  const lease = maintainLease({
    leaseMs, heartbeat: () => heartbeatServerJob(prisma,jobId,workerId,leaseMs), heartbeatCeilingMs: 30_000,
    shutdownSignal: options.signal, isCancelled: () => isServerJobCancelled(prisma,jobId),
  });
  const shouldStop = async () => lease.ownershipLost() || options.signal?.aborted === true || await isServerJobCancelled(prisma, jobId);
  try {
    if (!definition) {
      await failServerJob(prisma, jobId, workerId, `No handler registered for ${job.jobType}`);
      return;
    }
    const result = await definition.handler({
      prisma,
      database: options.database, smtp: options.smtp, publicUrl: options.publicUrl, signal: lease.signal,
      jobId,
      payload: parseJobPayload(job.payloadJson),
      isCancelled: shouldStop,
      updateProgress: async (update: JobProgressUpdate) => {
        if (await shouldStop()) return;
        await updateServerJobProgress(prisma, jobId, workerId, update);
      },
    });
    if (await shouldStop() || result?.['cancelled'] === true) {
      await stopOwnedJob(prisma, jobId, workerId, options.signal);
      return;
    }
    if (!await completeServerJob(prisma, jobId, workerId, result ?? { success: true })) await stopOwnedJob(prisma, jobId, workerId, options.signal);
  } catch (error) {
    if (error instanceof JobDeferredError) { await deferServerJob(prisma,jobId,workerId,error.availableAt); return; }
    if (error instanceof JobCancelledError || await shouldStop()) {
      await stopOwnedJob(prisma, jobId, workerId, options.signal);
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    await failServerJobOrRetry(prisma, jobId, workerId, message);
  } finally {
    lease.stop();
  }
}

async function stopOwnedJob(prisma: PrismaClient, jobId: string, workerId: string, signal?: AbortSignal): Promise<void> {
  if (await isServerJobCancelled(prisma, jobId)) return;
  if (signal?.aborted) await releaseServerJob(prisma, jobId, workerId);
}
