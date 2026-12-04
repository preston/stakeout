// Author: Preston Lee

import type { PrismaClient } from '@prisma/client';
import { enqueueJob } from './queue.ts';
import { getJobType } from './registry.ts';
import { computeNextRunAt, isScheduleFrequency, scheduleBucketKey, type ScheduleFrequency } from './scheduleTiming.ts';
import { assertJobPayload } from './payloads.ts';

export async function runSchedulerTick(prisma: PrismaClient, signal?: AbortSignal): Promise<number> {
  if (signal?.aborted) return 0;
  return prisma.$transaction(async transaction => {
    const locked = await transaction.$queryRaw<Array<{ locked: boolean }>>`
      SELECT pg_try_advisory_xact_lock(684561113020261021) AS locked`;
    if (!locked[0]?.locked) return 0;
    const due = await transaction.jobSchedule.findMany({
      where: { enabled: true, OR: [{ nextRunAt: null }, { nextRunAt: { lte: new Date() } }] },
      orderBy: { nextRunAt: 'asc' },
    });
    let enqueued = 0;
    for (const schedule of due) {
      if (signal?.aborted) break;
      const frequency = schedule.frequency;
      if (!isScheduleFrequency(frequency) || !getJobType(schedule.jobType) || getJobType(schedule.jobType)?.internal) {
        console.error(`Skipping job schedule ${schedule.id}: unknown ${schedule.jobType} ${schedule.frequency}`);
        continue;
      }
      const runAt = schedule.nextRunAt ?? new Date();
      const timing = { frequency: frequency as ScheduleFrequency, minuteOfHour: schedule.minuteOfHour, hourOfDay: schedule.hourOfDay };
      let payload: Record<string, unknown>;
      try { payload = assertJobPayload(schedule.jobType, schedule.payloadJson); }
      catch (error) {
        console.error(`Skipping job schedule ${schedule.id}:`, error instanceof Error ? error.message : String(error));
        continue;
      }
      try {
        const result = await enqueueJob(transaction, schedule.jobType, payload, {
          idempotencyKey: scheduleBucketKey(schedule.id, timing.frequency, runAt),
          scheduleId: schedule.id,
          createdByUserId: schedule.createdByUserId,
          availableAt: runAt,
        });
        if (result.created) enqueued += 1;
        await transaction.jobSchedule.update({
          where: { id: schedule.id },
          data: { lastRunAt: runAt, nextRunAt: computeNextRunAt(timing, new Date()) },
        });
      } catch (error) {
        console.error(`Job schedule ${schedule.id} failed to enqueue:`, error instanceof Error ? error.message : String(error));
      }
    }
    return enqueued;
  }, { timeout: 60_000 });
}
