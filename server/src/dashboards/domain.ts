import { Prisma, type PrismaClient, type Service } from '@prisma/client';
import { ApiError, notFound, nullableString, validatePresence } from '../api/errors.ts';
import { SERVICE_IMAGE_OMIT } from '../api/serialization.ts';

export type WritableService = Pick<Service, 'name' | 'host' | 'port' | 'http' | 'https' | 'httpPath' | 'bodyAssertKind' | 'bodyAssertExpression' | 'bodyAssertExpected' | 'httpPreview'>;
const ASSERT_KINDS = new Set(['text', 'jsonpath', 'xquery']);

export function assertReadable(isPublic: boolean, session: unknown): void {
  if (!session && !isPublic) notFound();
}

export function monitoringInput(input: Record<string, unknown>): Prisma.DashboardUpdateInput {
  const changes: Record<string, unknown> = {};
  for (const [json, field] of [['monitoring_enabled','monitoringEnabled'],['screenshots_enabled','screenshotsEnabled']] as const) {
    if (!(json in input)) continue;
    if (typeof input[json] !== 'boolean') throw new ApiError(422, { [json]: ['must be a boolean'] });
    changes[field] = input[json];
  }
  for (const [json, field] of [['check_interval_seconds','checkIntervalSeconds'],['screenshot_interval_seconds','screenshotIntervalSeconds'],['hourly_retention_days','hourlyRetentionDays'],['daily_retention_days','dailyRetentionDays'],['availability_retention_days','availabilityRetentionDays']] as const) {
    if (!(json in input)) continue;
    const value = input[json];
    const retention = json.endsWith('_days');
    if (retention && value === null) { changes[field] = null; continue; }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > (retention ? 365_000 : 86_400)) throw new ApiError(422, { [json]: [retention ? 'must be a positive number of days or null' : 'must be an integer between 1 and 86400'] });
    changes[field] = value;
  }
  return changes;
}

export function alertPolicyInput(input: Record<string, unknown>): Prisma.DashboardUpdateInput {
  const changes: Prisma.DashboardUpdateInput = {};
  if ('public' in input) {
    if (typeof input.public !== 'boolean') throw new ApiError(422, { public: ['must be a boolean'] });
    changes.isPublic = input.public;
  }
  for (const [json, field] of [['alert_on_degraded', 'alertOnDegraded'], ['alert_on_recovery', 'alertOnRecovery']] as const) {
    if (!(json in input)) continue;
    if (typeof input[json] !== 'boolean') throw new ApiError(422, { [json]: ['must be a boolean'] });
    changes[field] = input[json];
  }
  if ('alert_confirmations' in input) {
    const value = input.alert_confirmations;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 10) throw new ApiError(422, { alert_confirmations: ['must be an integer between 1 and 10'] });
    changes.alertConfirmations = value;
  }
  return changes;
}

export function destinationIds(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item))) {
    throw new ApiError(422, { alert_destination_ids: ['must be a list of ids'] });
  }
  return [...new Set(value)];
}

export async function lockDashboard(transaction: Prisma.TransactionClient, id: string) {
  await transaction.$queryRaw`SELECT id FROM "Dashboard" WHERE id=${id}::uuid FOR UPDATE`;
  const dashboard = await transaction.dashboard.findUnique({ where: { id } });
  if (!dashboard) notFound();
  return dashboard;
}

export async function lockService(transaction: Prisma.TransactionClient, id: string, dashboardId: string) {
  await transaction.$queryRaw`SELECT id FROM "Service" WHERE id=${id}::uuid AND "dashboardId"=${dashboardId}::uuid FOR UPDATE`;
  const service = await transaction.service.findFirst({ where: { id, dashboardId }, omit: SERVICE_IMAGE_OMIT });
  if (!service) notFound();
  return service;
}

export function serviceInput(input: Record<string, unknown>, existing?: WritableService): WritableService {
  const values: WritableService = existing ? {
    name: existing.name, host: existing.host, port: existing.port, http: existing.http,
    https: existing.https, httpPath: existing.httpPath, bodyAssertKind: existing.bodyAssertKind,
    bodyAssertExpression: existing.bodyAssertExpression, bodyAssertExpected: existing.bodyAssertExpected, httpPreview: existing.httpPreview,
  } : { name: '', host: '', port: 0, http: true, https: false, httpPath: '', bodyAssertKind: null, bodyAssertExpression: null, bodyAssertExpected: null, httpPreview: true };
  for (const field of ['name', 'host'] as const) {
    const value = nullableString(input[field]);
    if (value !== undefined) values[field] = value ?? '';
  }
  const path = nullableString(input.http_path);
  if (path === null) throw new ApiError(422, { http_path: ["can't be null"] });
  if (path !== undefined) values.httpPath = path;
  if ('body_assert_kind' in input) {
    const kind = input.body_assert_kind;
    if (kind === null || kind === '') values.bodyAssertKind = null;
    else if (typeof kind === 'string' && ASSERT_KINDS.has(kind)) values.bodyAssertKind = kind;
    else throw new ApiError(422, { body_assert_kind: ['must be text, jsonpath, xquery, or empty'] });
  }
  const expression = nullableString(input.body_assert_expression);
  if (expression !== undefined) values.bodyAssertExpression = expression;
  const expected = nullableString(input.body_assert_expected);
  if (expected !== undefined) values.bodyAssertExpected = expected;
  if (!values.bodyAssertKind) {
    values.bodyAssertExpression = null;
    values.bodyAssertExpected = null;
  } else if (!values.bodyAssertExpression?.trim()) throw new ApiError(422, { body_assert_expression: ["can't be blank"] });
  for (const field of ['http', 'https', 'httpPreview'] as const) {
    const key = field === 'httpPreview' ? 'http_preview' : field;
    const value = input[key];
    if (value !== undefined) {
      if (typeof value !== 'boolean') throw new ApiError(422, { [key]: ['must be a boolean'] });
      values[field] = value;
    }
  }
  if ('port' in input) {
    const port = typeof input.port === 'number' ? input.port : NaN;
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ApiError(422, { port: ['must be an integer between 0 and 65535'] });
    values.port = port;
  }
  validatePresence({ name: values.name, host: values.host });
  return values;
}

/** Return only one metadata page's IDs; search never materializes every match in Node. */
export async function servicePage(prisma:PrismaClient,dashboardId:string,options:{text?:string;ids?:string[];field:'name'|'createdAt'|'updatedAt';order:'asc'|'desc';page:number;limit:number}) {
  const {text,ids,field,order,page,limit}=options;
  const column=Prisma.raw(`"${field}"`); // Caller selects from its fixed field allowlist.
  const selected=ids ? ids.length ? Prisma.sql`AND s.id IN (${Prisma.join(ids.map(id=>Prisma.sql`${id}::uuid`))})` : Prisma.sql`AND false` : Prisma.empty;
  const matching=text===undefined ? Prisma.empty : Prisma.sql`AND to_tsvector('simple',s.name) @@ ${prefixSearch(text)}`;
  const [result]=await prisma.$queryRaw<Array<{ids:string[];total:bigint}>>(Prisma.sql`WITH matches AS NOT MATERIALIZED (
    SELECT s.id,s.${column} AS sort_value FROM "Service" s WHERE s."dashboardId"=${dashboardId}::uuid ${selected} ${matching}
  ), page AS (SELECT id,sort_value FROM matches ORDER BY sort_value ${Prisma.raw(order)} NULLS LAST,id LIMIT ${limit} OFFSET ${(page-1)*limit})
  SELECT ARRAY(SELECT id FROM page ORDER BY sort_value ${Prisma.raw(order)} NULLS LAST,id) AS ids,(SELECT count(*) FROM matches) AS total`);
  return {ids:result?.ids??[],total:Number(result?.total??0)};
}
function prefixSearch(text:string) {
  return Prisma.sql`to_tsquery('simple', (SELECT string_agg(quote_literal(lexeme) || ':*', ' & ') FROM unnest(tsvector_to_array(to_tsvector('simple', ${text}))) lexeme))`;
}

export async function dashboardSearchIds(prisma: PrismaClient, text: string): Promise<string[]> {
  // Match every search term with a PostgreSQL prefix query.
  const expression = prefixSearch(text);
  const rows = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id FROM "Dashboard" WHERE to_tsvector('simple', coalesce(name, '')) @@ ${expression}`);
  return rows.map(row => row.id);
}

