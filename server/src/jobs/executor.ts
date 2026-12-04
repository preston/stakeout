import { checkService, JOB_TIMEOUT_MS, type CheckConfiguration } from './checkService.ts';
import { maintainLease } from './lease.ts';
import { DEFAULT_LEASE_MS, failJob, heartbeatJob, releaseJob, type ServiceCheckJob } from './queue.ts';

export async function executeJob(
  job: ServiceCheckJob,
  configuration: CheckConfiguration,
  options: { signal?: AbortSignal; leaseMs?: number; timeoutMs?: number } = {},
): Promise<void> {
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const lease = maintainLease({
    leaseMs, heartbeat: () => heartbeatJob(job,leaseMs), heartbeatCeilingMs: 15_000,
    shutdownSignal: options.signal, timeoutMs: options.timeoutMs ?? JOB_TIMEOUT_MS,
    timeoutMessage: 'Service check exceeded its 60 second deadline',
  });
  try {
    await checkService(job, configuration, lease.signal);
  } catch (error) {
    if (options.signal?.aborted) await releaseJob(job);
    else await failJob(job, error);
  } finally {
    lease.stop();
  }
}
