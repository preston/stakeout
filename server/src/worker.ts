import { randomUUID } from 'node:crypto';
import { writeFile, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { pathToFileURL } from 'node:url';
import { readConfig } from './config.ts';
import { assertDatabaseReady, DatabaseNotReadyError } from './db/migrate.ts';
import { createPrisma } from './db/prisma.ts';
import { executeJob } from './jobs/executor.ts';
import { claimNextJob, closeJobDatabase, configureJobDatabase, jobDatabase, pruneFinishedJobs, recoverExpiredJobs,
  reconcileHistories, scheduleDueServiceJobs, type JobKind } from './jobs/queue.ts';
import { pruneHistory } from './history/recording.ts';
import { executeServerJob } from './server-jobs/executor.ts';
import { initializeServerJobs } from './server-jobs/index.ts';
import { claimNextServerJob, requeueStaleServerJobs } from './server-jobs/queue.ts';
import { runSchedulerTick } from './server-jobs/scheduler.ts';

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** Readiness only: schema migrations belong to the server entry point. */
export async function waitForDatabase(
  signal: AbortSignal,
  pollIntervalMs = 1000,
  timeoutMs = 120_000,
  databaseUrl = readConfig().databaseUrl,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastReason = 'Database is not available';
  while (!signal.aborted) {
    try {
      await assertDatabaseReady(databaseUrl);
      return;
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (!(error instanceof DatabaseNotReadyError)
        && !['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', '57P03', '53300'].includes(code)) {
        throw error;
      }
      lastReason = error instanceof Error ? error.message : String(error);
      if (Date.now() >= deadline) {
        throw new Error(`Worker database readiness timed out after ${timeoutMs}ms: ${lastReason}`);
      }
      await sleep(pollIntervalMs, signal);
    }
  }
}

export async function runWorker(signal: AbortSignal): Promise<void> {
  const configuration = readConfig();
  configureJobDatabase(configuration.databaseUrl);
  try {
    await waitForDatabase(signal, configuration.jobPollIntervalMs, 120_000, configuration.databaseUrl);
    if (signal.aborted) return;
    initializeServerJobs();
    const jobs = createPrisma(configuration.databaseUrl);
    const instanceId = randomUUID();
    const identity = `${hostname()}:${process.pid}:${instanceId}`;
    const identityFile = process.env.STAKEOUT_SERVER_WORKER_ID_FILE;
    let registered = false;
    let identityWritten = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const heartbeatState: {work: Promise<unknown> | null} = {work:null};
    try {
      await jobs.workerRuntime.create({ data: { id: instanceId, hostname: hostname(), pid: process.pid, heartbeatAt: new Date() } });
      registered = true;
      if (identityFile) { await writeFile(identityFile, instanceId, { mode: 0o600 }); identityWritten = true; }
      heartbeat = setInterval(() => {
        if (heartbeatState.work || signal.aborted) return;
        heartbeatState.work = jobs.workerRuntime.update({where:{id:instanceId},data:{heartbeatAt:new Date()}})
          .catch(error => console.error('Worker heartbeat failed:', error instanceof Error ? error.message : String(error)))
          .finally(() => { heartbeatState.work = null; });
      }, 10_000);
      const consumer = async (kind: JobKind, index: number) => {
        while (!signal.aborted) {
          try {
            const job = kind === 'screenshot'
              ? await claimNextJob(`${identity}:failure_screenshot:${index}`, configuration.jobLeaseMs, 'failure_screenshot')
                ?? await claimNextJob(`${identity}:${kind}:${index}`, configuration.jobLeaseMs, kind)
              : await claimNextJob(`${identity}:${kind}:${index}`, configuration.jobLeaseMs, kind);
            if (job) {
              await executeJob(job, configuration, { signal, leaseMs: configuration.jobLeaseMs });
            } else {
              await sleep(configuration.jobPollIntervalMs, signal);
            }
          } catch (error) {
            console.error(`${kind} worker failed:`, error instanceof Error ? error.message : String(error));
            await sleep(configuration.jobPollIntervalMs, signal);
          }
        }
      };
      const maintenance = async () => {
        let lastPruneAt = 0;
        let lastReconcileAt = 0;
        while (!signal.aborted) {
          try {
            await recoverExpiredJobs();
            await scheduleDueServiceJobs();
            await jobs.workerRuntime.update({where:{id:instanceId},data:{monitoringSchedulerSucceededAt:new Date()}});
            if (Date.now() - lastReconcileAt >= 5000) {
              await reconcileHistories();
              lastReconcileAt = Date.now();
            }
            if (Date.now() - lastPruneAt >= configuration.historyPruneIntervalMs) {
              await pruneFinishedJobs();
              await pruneHistory(jobDatabase(), configuration.historyPruneBatchSize);
              lastPruneAt = Date.now();
            }
          } catch (error) {
            console.error('Monitoring maintenance failed:', error instanceof Error ? error.message : String(error));
          }
          await sleep(configuration.jobPollIntervalMs, signal);
        }
      };
      const serverJobs = async (index: number) => {
        const workerId = `${identity}:server:${index}`;
        while (!signal.aborted) {
          try {
            const job = await claimNextServerJob(jobs, workerId, configuration.serverJobLeaseMs);
            if (job) await executeServerJob(jobs, job.id, workerId, { signal, leaseMs: configuration.serverJobLeaseMs, database: jobDatabase(), smtp: configuration.smtp, publicUrl: configuration.publicUrl });
            else await sleep(configuration.jobPollIntervalMs, signal);
          } catch (error) {
            console.error('Server job worker failed:', error instanceof Error ? error.message : String(error));
            await sleep(configuration.jobPollIntervalMs, signal);
          }
        }
      };
      const serverScheduler = async () => {
        while (!signal.aborted) {
          try {
            await requeueStaleServerJobs(jobs);
            await runSchedulerTick(jobs, signal);
            await jobs.workerRuntime.update({where:{id:instanceId},data:{schedulerSucceededAt:new Date()}});
          } catch (error) {
            console.error('Server job scheduler failed:', error instanceof Error ? error.message : String(error));
          }
          await sleep(60_000, signal);
        }
      };
      console.log(`stakeout-worker started (${configuration.workerConcurrency} availability, ${configuration.screenshotWorkerConcurrency} screenshot, ${configuration.serverJobWorkerConcurrency} server job consumers)`);
      await Promise.all([
        maintenance(),
        serverScheduler(),
        ...Array.from({ length: configuration.workerConcurrency }, (_, index) => consumer('availability', index)),
        ...Array.from({ length: configuration.screenshotWorkerConcurrency }, (_, index) => consumer('screenshot', index)),
        ...Array.from({ length: configuration.serverJobWorkerConcurrency }, (_, index) => serverJobs(index)),
      ]);
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      if (heartbeatState.work) await heartbeatState.work.catch(() => {});
      if (registered) await jobs.workerRuntime.update({where:{id:instanceId},data:{stoppedAt:new Date()}}).catch(() => {});
      if (identityFile && identityWritten) await unlink(identityFile).catch(() => {});
      await jobs.$disconnect();
    }
  } finally { await closeJobDatabase(); }
}

export async function main(): Promise<void> {
  const controller = new AbortController();
  const shutdown = () => controller.abort();
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  try {
    await runWorker(controller.signal);
  } finally {
    process.removeListener('SIGINT', shutdown);
    process.removeListener('SIGTERM', shutdown);
    await closeJobDatabase();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
