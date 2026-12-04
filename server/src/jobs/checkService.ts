import http from 'node:http';
import https from 'node:https';
import { serviceTargetUrl } from '@stakeout/core';
import { jobDatabase, withOwnedJob, type ServiceCheckJob } from './queue.ts';
import { recordAvailabilityObservation } from '../history/recording.ts';
import { createScreenshotPreview, screenshotHash } from '../screenshots.ts';
import { assertBody, BODY_ASSERT_LIMIT, type BodyAssertKind } from '../checks/assert-body.ts';
import { describeTransportError } from '../checks/tls-reason.ts';
import { evaluateAlert } from '../alerts/evaluate.ts';
import { persistAlertEvent } from '../alerts/dispatch.ts';
import { failureScreenshotUrl, type AlertPayload } from '../alerts/payload.ts';
import { enqueueFailureScreenshot } from './queue.ts';
import type { SmtpSettings } from '../config.ts';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const JOB_TIMEOUT_MS = 60_000;
export const CONNECT_TIMEOUT_MS = 5_000;
export const READ_TIMEOUT_MS = 10_000;
export const SCREENSHOT_TIMEOUT_MS = 15_000;

export interface CheckConfiguration {
  chromeUrl?: string;
  chromeToken?: string;
  publicUrl?: string;
  smtp?: SmtpSettings | null;
}

export interface ServiceSnapshot {
  id: string;
  dashboardId: string | null;
  host: string;
  port: number;
  http: boolean | null;
  https: boolean | null;
  httpPath: string;
  httpPathLast: boolean | null;
  httpsPathLast: boolean | null;
  httpPreview: boolean | null;
  name: string;
  dashboardName: string | null;
  isPublic: boolean;
  bodyAssertKind: BodyAssertKind | null;
  bodyAssertExpression: string | null;
  bodyAssertExpected: string | null;
  alertConfirmations: number;
  alertOnDegraded: boolean;
  alertOnRecovery: boolean;
  httpScreenshotHash: string | null;
  configRevision: number;
  monitoringRevision: number;
  monitoringEnabled: boolean;
  screenshotsEnabled: boolean;
  checkIntervalSeconds: number;
  screenshotIntervalSeconds: number;
  screenshotDemandUntil: Date | null;
  checkedAt: Date | null;
  screenshotCheckedAt: Date | null;
  availabilityCheckRequestedAt: Date | null;
  alertIncidentId: string | null;
  failureScreenshotRequestedIncidentId: string | null;
}

interface HttpResponse {
  status: number;
  body: Buffer;
}

/** Redirects remain observations of the configured endpoint. */
function request(
  url: URL,
  options: { signal: AbortSignal; method?: string; body?: string; readTimeoutMs?: number; collectBody?: boolean; maxBytes?: number },
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    let connected = false;
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.request(url, {
      method: options.method ?? 'GET',
      agent: false,
      signal: options.signal,
      ...(options.body ? { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' } } : {}),
    });
    const connectTimer = setTimeout(() => req.destroy(new Error('Connection timed out')), CONNECT_TIMEOUT_MS);
    const fail = (error: Error) => {
      clearTimeout(connectTimer);
      reject(error);
    };
    req.once('error', fail);
    req.once('socket', (socket) => {
      const ready = () => {
        connected = true;
        clearTimeout(connectTimer);
        req.setTimeout(options.readTimeoutMs ?? READ_TIMEOUT_MS, () => req.destroy(new Error('Read timed out')));
      };
      if (!socket.connecting && url.protocol === 'http:') ready();
      else socket.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', ready);
    });
    req.once('response', (response) => {
      if (!connected) clearTimeout(connectTimer);
      const status = response.statusCode ?? 0;
      const successful = status >= 200 && status < 400;
      if (!options.collectBody || !successful) {
        // Availability depends on the HTTP status, including streaming endpoints.
        // Stop reading immediately so an endless body cannot consume a worker.
        clearTimeout(connectTimer);
        resolve({ status, body: Buffer.alloc(0) });
        response.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let length = 0;
      const maxBytes = options.maxBytes ?? 32 * 1024 * 1024;
      response.on('data', (chunk: Buffer) => {
        length += chunk.length;
        if (length > maxBytes) {
          response.destroy(new Error(maxBytes === BODY_ASSERT_LIMIT ? 'Response body exceeds 2 MB' : 'Screenshot exceeds 32 MB'));
          return;
        }
        chunks.push(chunk);
      });
      response.once('error', fail);
      response.once('aborted', () => fail(new Error('Response was interrupted')));
      response.once('end', () => {
        clearTimeout(connectTimer);
        resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks) });
      });
    });
    req.end(options.body);
  });
}

export function serviceUrl(service: Pick<ServiceSnapshot, 'host' | 'port' | 'httpPath'>, secure: boolean): URL {
  return new URL(serviceTargetUrl({ ...service, http_path: service.httpPath }, secure));
}

export function browserlessScreenshotUrl(chromeUrl: string, token?: string): URL {
  const input = chromeUrl.trim().replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https:');
  const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(input) ? input : `http://${input}`);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Browserless URL must use HTTP(S) or WS(S)');
  if (!url.pathname.replace(/\/+$/, '').endsWith('/screenshot')) {
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/screenshot`;
  }
  if (token) url.searchParams.set('token', token);
  return url;
}

export function screenshotRequestBody(url: string): string {
  return JSON.stringify({
    url,
    viewport: { width: 1280, height: 1280 },
    options: { type: 'png' },
    gotoOptions: { waitUntil: 'networkidle2', timeout: 5000 },
  });
}

export async function fetchScreenshot(
  targetUrl: string,
  configuration: CheckConfiguration,
  signal: AbortSignal,
): Promise<Buffer | null> {
  if (!configuration.chromeUrl?.trim()) return null;
  try {
    const result = await request(browserlessScreenshotUrl(configuration.chromeUrl, configuration.chromeToken), {
      signal: AbortSignal.any([signal, AbortSignal.timeout(SCREENSHOT_TIMEOUT_MS)]),
      method: 'POST',
      body: screenshotRequestBody(targetUrl),
      readTimeoutMs: SCREENSHOT_TIMEOUT_MS,
      collectBody: true,
    });
    return result.status >= 200 && result.status < 300 && result.body.subarray(0, 8).equals(PNG_MAGIC)
      ? result.body : null;
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    // Browserless outages/non-image responses clear previews without marking a
    // healthy service unavailable or making the entire check retry forever.
    return null;
  }
}

export interface ProtocolObservation {
  up: boolean;
  status: number | null;
  error: string | null;
  durationMs: number | null;
  assertion?: boolean | null;
}

async function checkAvailability(service: ServiceSnapshot, secure: boolean, signal: AbortSignal): Promise<ProtocolObservation> {
  const started = performance.now();
  const asserting = Boolean(service.bodyAssertKind);
  try {
    const result = await request(serviceUrl(service, secure), { signal, collectBody: asserting, maxBytes: BODY_ASSERT_LIMIT });
    const up = result.status >= 200 && result.status < 400;
    const durationMs = Math.max(0, performance.now() - started);
    if (!up || !service.bodyAssertKind) {
      return { up, status: result.status, error: up ? null : `HTTP ${result.status}`, durationMs, assertion: null };
    }
    const verdict = assertBody(service.bodyAssertKind, service.bodyAssertExpression ?? '', service.bodyAssertExpected, result.body);
    return verdict.ok ? { up: true, status: result.status, error: null, durationMs, assertion: true }
      : { up: false, status: result.status, error: verdict.error, durationMs, assertion: false };
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    return { up: false, status: null, durationMs: null, error: describeTransportError(error), assertion: null };
  }
}

async function snapshot(serviceId: string): Promise<ServiceSnapshot | undefined> {
  const found = await jobDatabase().query<ServiceSnapshot>(
    `SELECT s.id, s."dashboardId", s.name, s.host, s.port, s.http, s.https, s."httpPath", s."httpPathLast", s."httpsPathLast",
       s."httpPreview", s."bodyAssertKind", s."bodyAssertExpression", s."bodyAssertExpected", s."httpScreenshotHash",s."alertIncidentId",s."failureScreenshotRequestedIncidentId",
       s."configRevision", s."checkedAt" AT TIME ZONE 'UTC' AS "checkedAt", s."screenshotCheckedAt", s."availabilityCheckRequestedAt", d."monitoringRevision",
       d.name AS "dashboardName", d."public" AS "isPublic", d."alertConfirmations", d."alertOnDegraded", d."alertOnRecovery",
       d."monitoringEnabled", d."screenshotsEnabled", d."checkIntervalSeconds", d."screenshotIntervalSeconds",
       d."screenshotDemandUntil"
     FROM "Service" s JOIN "Dashboard" d ON d.id = s."dashboardId" WHERE s.id = $1`, [serviceId],
  );
  return found.rows[0];
}

/** Availability and screenshots only share the durable queue and target snapshot. */
export async function checkService(job: ServiceCheckJob, configuration: CheckConfiguration, signal: AbortSignal): Promise<boolean> {
  if (job.kind === 'screenshot') return checkServiceScreenshot(job, configuration, signal);
  if (job.kind === 'failure_screenshot') return checkFailureScreenshot(job, configuration, signal);
  signal.throwIfAborted();
  const service = await snapshot(job.serviceId);
  if (!service || !service.monitoringEnabled || !(service.http || service.https)
    || (!service.availabilityCheckRequestedAt && service.checkedAt && service.checkedAt.getTime() > Date.now() - service.checkIntervalSeconds * 1000)) {
    // A settings edit can request a check while this claim waits for its locks.
    // Leave it due; claim eligibility still enforces pauses and normal cadence.
    await withOwnedJob(job, async () => false);
    return false;
  }
  const observation = {
    http: service.http ? await checkAvailability(service, false, signal) : null,
    https: service.https ? await checkAvailability(service, true, signal) : null,
  };
  signal.throwIfAborted();
  let changed = false;
  await withOwnedJob(job, async (client) => {
    signal.throwIfAborted();
    // History follows accepted observations. A completion waiting on settings or
    // maintenance locks must not write a result into an already closed period.
    const observedAt = new Date();
    const previous = (await client.query<{ state: string | null }>(
      `SELECT state FROM "AvailabilityInterval" WHERE "serviceId"=$1 AND "endedAt" IS NULL`, [service.id])).rows[0]?.state ?? null;
    const result = await client.query<{ dashboardId: string | null }>(
      `UPDATE "Service" s SET "httpPathLast" = $4, "httpsPathLast" = $5, "bodyAssertLast" = $7,
         "checkedAt" = $6::timestamptz AT TIME ZONE 'UTC', "availabilityCheckRequestedAt" = NULL,
         "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
       FROM "Dashboard" d WHERE s.id = $1 AND s."configRevision" = $2
         AND d.id = s."dashboardId" AND d."monitoringRevision" = $3 AND d."monitoringEnabled"
         AND (s.http IS TRUE OR s.https IS TRUE) RETURNING s."dashboardId"`,
      [service.id, service.configRevision, service.monitoringRevision,
        observation.http?.up ?? service.httpPathLast, observation.https?.up ?? service.httpsPathLast, observedAt,
        bodyAssertLast(service, observation)],
    );
    if (!result.rowCount) return false;
    const recorded = await recordAvailabilityObservation(client, service.id, observation, observedAt);
    changed = recorded;
    if (!recorded || !service.dashboardId) return;
    const state = observedState(service, observation);
    if (state !== 'up' && state !== 'degraded' && state !== 'down') return;
    const decision = await evaluateAlert(client, {
      serviceId: service.id, state, confirmations: service.alertConfirmations,
      alertOnDegraded: service.alertOnDegraded, alertOnRecovery: service.alertOnRecovery,
    });
    if (decision) {
      const url = failureScreenshotUrl(configuration.publicUrl ?? '', service.dashboardId, service.id, decision.failureScreenshotHash, service.isPublic);
      const pending: AlertPayload = {
        event: decision.event, at: observedAt.toISOString(), state, previous_state: previous,
        reason: [observation.http?.error, observation.https?.error].filter(Boolean).join('; ') || null,
        dashboard: { id: service.dashboardId, name: service.dashboardName },
        service: { id: service.id, name: service.name },
        ...(url ? { failure_screenshot_url: url } : {}),
      };
      await persistAlertEvent(client,service.dashboardId,service.id,decision.incidentId,pending);
      if (decision.enqueueFailureScreenshot && service.screenshotsEnabled && service.httpPreview && configuration.chromeUrl) {
        await enqueueFailureScreenshot(service.id,decision.incidentId,client);
      }
    }
    await client.query(`UPDATE "Dashboard" SET "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC' WHERE id = $1`, [service.dashboardId]);
    signal.throwIfAborted();
  });
  return changed;
}

function observedState(service: ServiceSnapshot, observation: { http: ProtocolObservation | null; https: ProtocolObservation | null }): 'up' | 'degraded' | 'down' {
  const checks = [service.http ? observation.http : null, service.https ? observation.https : null].filter((value): value is ProtocolObservation => value !== null);
  const successes = checks.filter(check => check.up).length;
  return successes === checks.length ? 'up' : successes === 0 ? 'down' : 'degraded';
}

function bodyAssertLast(service: ServiceSnapshot, observation: { http: ProtocolObservation | null; https: ProtocolObservation | null }): boolean | null {
  if (!service.bodyAssertKind) return null;
  const results = [service.http ? observation.http : null,service.https ? observation.https : null].filter((item): item is ProtocolObservation => item !== null).map(item=>item.assertion ?? null);
  return results.includes(false) ? false : results.includes(null) || results.length===0 ? null : true;
}

export async function checkServiceScreenshot(job: ServiceCheckJob, configuration: CheckConfiguration, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  const service = await snapshot(job.serviceId);
  if (!service || !service.screenshotsEnabled || !service.httpPreview || !(service.http || service.https)
    || !service.screenshotDemandUntil || service.screenshotDemandUntil.getTime() <= Date.now()
    || (service.screenshotCheckedAt && service.screenshotCheckedAt.getTime() > Date.now() - service.screenshotIntervalSeconds * 1000)) {
    await withOwnedJob(job, async () => {});
    return false;
  }
  let screenshot = await fetchScreenshot(serviceUrl(service, Boolean(service.https)).toString(), configuration, signal);
  let preview: Buffer | null = null;
  if (screenshot) {
    try { preview = await createScreenshotPreview(screenshot); }
    catch { screenshot = null; }
  }
  signal.throwIfAborted();
  let changed = false;
  const failed = (service.http && service.httpPathLast === false) || (service.https && service.httpsPathLast === false);
  // Keep the last successful preview when the page is down or this capture failed.
  const preserve = Boolean(service.httpScreenshotHash && (failed || !screenshot));
  await withOwnedJob(job, async (client) => {
    signal.throwIfAborted();
    const result = await client.query(
      `UPDATE "Service" s SET "httpScreenshot" = CASE WHEN $7::boolean THEN s."httpScreenshot" ELSE $4 END,
         "httpScreenshotHash" = CASE WHEN $7::boolean THEN s."httpScreenshotHash" ELSE $5 END,
         "httpScreenshotPreview" = CASE WHEN $7::boolean THEN s."httpScreenshotPreview" ELSE $6 END,
         "screenshotCapturedAt" = CASE WHEN NOT $7::boolean AND $4::bytea IS NOT NULL THEN clock_timestamp() ELSE s."screenshotCapturedAt" END,
         "screenshotLastError" = CASE WHEN $4::bytea IS NULL THEN 'Screenshot capture failed or the retained image is from an earlier successful check.' ELSE NULL END,
         "screenshotCheckedAt" = clock_timestamp(), "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
       FROM "Dashboard" d WHERE s.id = $1 AND s."configRevision" = $2 AND s."httpPreview" IS TRUE
         AND d.id = s."dashboardId" AND d."monitoringRevision" = $3 AND d."screenshotsEnabled"
         AND d."screenshotDemandUntil" > clock_timestamp()
         AND (s.http IS TRUE OR s.https IS TRUE)`,
      [service.id, service.configRevision, service.monitoringRevision, preserve ? null : screenshot,
        preserve || !screenshot ? null : screenshotHash(screenshot), preserve ? null : preview, preserve],
    );
    changed = Boolean(result.rowCount);
    if (!changed) return false;
    if (service.dashboardId) {
      await client.query(`UPDATE "Dashboard" SET "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC' WHERE id = $1`, [service.dashboardId]);
    }
    signal.throwIfAborted();
  });
  return changed;
}

export async function checkFailureScreenshot(job: ServiceCheckJob, configuration: CheckConfiguration, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  const service = await snapshot(job.serviceId);
  let screenshot: Buffer | null = null;
  let preview: Buffer | null = null;
  const incidentId = job.incidentId;
  if (incidentId && service?.alertIncidentId === incidentId && service.failureScreenshotRequestedIncidentId === incidentId && service.screenshotsEnabled && service.httpPreview && (service.http || service.https) && configuration.chromeUrl) {
    try {
      screenshot = await fetchScreenshot(serviceUrl(service, Boolean(service.https)).toString(), configuration, signal);
      if (screenshot) preview = await createScreenshotPreview(screenshot);
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      screenshot = null;
      console.error('Failure screenshot capture failed:', error instanceof Error ? error.message : String(error));
    }
  }
  if (!service) {
    await withOwnedJob(job, async () => {});
    return false;
  }
  signal.throwIfAborted();
  let accepted = false;
  await withOwnedJob(job, async (client) => {
    if (!screenshot || !preview || !incidentId) return false;
    const result = await client.query(
      `UPDATE "Service" s SET "failureScreenshot"=$2, "failureScreenshotHash"=$3, "failureScreenshotPreview"=$4,
         "failureScreenshotAt"=clock_timestamp(), "failureScreenshotIncidentId"=$6,"failureScreenshotRequestedIncidentId"=NULL,"updatedAt"=clock_timestamp() AT TIME ZONE 'UTC'
       FROM "Dashboard" d WHERE s.id=$1 AND s."configRevision"=$5 AND s."alertIncidentId"=$6 AND s."failureScreenshotRequestedIncidentId"=$6
         AND d.id=s."dashboardId" AND d."screenshotsEnabled" AND d."monitoringRevision"=$7 AND s."httpPreview" IS TRUE`,
      [service.id, screenshot, screenshotHash(screenshot), preview, service.configRevision,incidentId,service.monitoringRevision]);
    accepted = Boolean(result.rowCount);
    return accepted;
  });
  return accepted;
}
