// Author: Preston Lee

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TERMINAL = ['completed', 'failed', 'cancelled'] as const;
export type TerminalJobStatus = (typeof TERMINAL)[number];

export function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

function objectPayload(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('payload must be a JSON object');
  return value as Record<string, unknown>;
}

/** Normalize a payload for a known job type. Other registered types must still be JSON objects. */
export function assertJobPayload(jobType: string, value: unknown): Record<string, unknown> {
  if (jobType === 'alert.deliver') {
    const payload=objectPayload(value);
    if (typeof payload['deliveryId'] !== 'string' || !UUID.test(payload['deliveryId'])) throw new Error('deliveryId must be a uuid');
    return {deliveryId:payload['deliveryId']};
  }
  if (jobType === 'history.prune') return historyPrunePayload(value);
  if (jobType === 'screenshots.clear') return screenshotClearPayload(value);
  if (jobType === 'server_jobs.prune') {
    const parsed = serverJobsPrunePayload(value);
    return { statuses: parsed.statuses, before: parsed.before?.toISOString() ?? null, after: parsed.after?.toISOString() ?? null, limit: parsed.limit, order: parsed.order };
  }
  return objectPayload(value);
}

export function historyPrunePayload(value: unknown): { batchSize: number; olderThan?: string } {
  const body = objectPayload(value);
  let batchSize = 1000;
  if (body['batchSize'] !== undefined) {
    const size = body['batchSize'];
    if (typeof size !== 'number' || !Number.isInteger(size) || size < 1 || size > 5000) {
      throw new Error('batchSize must be an integer between 1 and 5000');
    }
    batchSize = size;
  }
  const raw = body['olderThan'];
  if (raw === undefined || raw === null || raw === '') return { batchSize };
  if (typeof raw !== 'string' || Number.isNaN(Date.parse(raw))) throw new Error('olderThan must be an ISO timestamp');
  if (Date.parse(raw) > Date.now()) throw new Error('olderThan must not be in the future');
  return { batchSize, olderThan: new Date(raw).toISOString() };
}

export function screenshotClearPayload(value: unknown): { scope: 'all' | 'dashboard' | 'service'; dashboardId: string | null; serviceId: string | null } {
  const body = objectPayload(value);
  const scope = body['scope'];
  if (scope === 'all') return { scope, dashboardId: null, serviceId: null };
  if (scope === 'dashboard') {
    const dashboardId = body['dashboardId'];
    if (typeof dashboardId !== 'string' || !UUID.test(dashboardId)) throw new Error('dashboardId must be a uuid');
    return { scope, dashboardId, serviceId: null };
  }
  if (scope === 'service') {
    const serviceId = body['serviceId'];
    if (typeof serviceId !== 'string' || !UUID.test(serviceId)) throw new Error('serviceId must be a uuid');
    return { scope, dashboardId: null, serviceId };
  }
  throw new Error('scope must be all, dashboard, or service');
}

export function serverJobsPrunePayload(value: unknown): { statuses: TerminalJobStatus[]; before: Date | null; after: Date | null; limit: number; order: 'oldest' | 'newest' } {
  const body = objectPayload(value);
  const raw = body['statuses'] === undefined ? [...TERMINAL] : body['statuses'];
  if (!Array.isArray(raw) || raw.length === 0 || raw.some(status => typeof status !== 'string' || !(TERMINAL as readonly string[]).includes(status))) {
    throw new Error('statuses must list completed, failed, and/or cancelled');
  }
  const order = body['order'] === undefined ? 'oldest' : body['order'];
  if (order !== 'oldest' && order !== 'newest') throw new Error('order must be oldest or newest');
  const limit = body['limit'] === undefined ? 0 : body['limit'];
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0 || limit > 1_000_000) throw new Error('limit must be an integer from 0 (unlimited) through 1000000');
  return {
    statuses: [...new Set(raw)] as TerminalJobStatus[],
    before: optionalDate(body['before'], 'before'),
    after: optionalDate(body['after'], 'after'),
    limit,
    order,
  };
}

function optionalDate(value: unknown, field: string): Date | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) throw new Error(`${field} must be an ISO timestamp`);
  return new Date(value);
}
