/** Shared lease control; persistence and retry semantics remain with each queue. */
export function maintainLease(options: {
  leaseMs: number;
  heartbeat: () => Promise<boolean>;
  heartbeatCeilingMs: number;
  shutdownSignal?: AbortSignal;
  timeoutMs?: number;
  timeoutMessage?: string;
  isCancelled?: () => Promise<boolean>;
}) {
  const controller = new AbortController();
  let lost = false;
  let closed = false;
  const shutdown = () => controller.abort(new Error('Worker is shutting down'));
  if (options.shutdownSignal?.aborted) shutdown();
  else options.shutdownSignal?.addEventListener('abort', shutdown, {once:true});
  const poll = (check:()=>Promise<void>, intervalMs:number) => {
    let running = false;
    return setInterval(() => {
      if (closed || running || controller.signal.aborted) return;
      running = true;
      void check().catch(() => {
        if (!closed) { lost = true; controller.abort(new Error('Job lease check failed')); }
      }).finally(() => { running = false; });
    }, intervalMs);
  };
  const heartbeat = poll(async () => {
    const owned = await options.heartbeat();
    if (!owned && !closed) { lost = true; controller.abort(new Error('Job lease was lost')); }
  }, Math.max(100, Math.min(options.heartbeatCeilingMs, Math.floor(options.leaseMs / 3))));
  const cancellation = options.isCancelled ? poll(async () => {
    if (await options.isCancelled!() && !closed) controller.abort(new Error('Job was cancelled'));
  },1000) : undefined;
  const timeout = options.timeoutMs === undefined ? undefined : setTimeout(() => {
    controller.abort(new Error(options.timeoutMessage ?? 'Job deadline exceeded'));
  },options.timeoutMs);
  return {
    signal: controller.signal,
    ownershipLost: () => lost,
    stop: () => {
      closed = true;
      clearInterval(heartbeat);
      if (cancellation) clearInterval(cancellation);
      if (timeout) clearTimeout(timeout);
      options.shutdownSignal?.removeEventListener('abort',shutdown);
    },
  };
}
