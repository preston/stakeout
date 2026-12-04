import { randomUUID } from 'node:crypto';
import type { HistoryDatabase } from '../history/recording.ts';
import type { AlertEvent } from './payload.ts';

export interface AlertEvaluation {
  event: AlertEvent;
  incidentId: string;
  enqueueFailureScreenshot: boolean;
  failureScreenshotHash: string | null;
}

/** Updates streak inside the caller's transaction. Enter and exit only; flaps while active do not re-alert. */
export async function evaluateAlert(db: HistoryDatabase, input: {
  serviceId: string;
  state: 'up' | 'degraded' | 'down';
  confirmations: number;
  alertOnDegraded: boolean;
  alertOnRecovery: boolean;
}): Promise<AlertEvaluation | null> {
  const current = (await db.query<{ alertFailureStreak: number; alertActive: boolean; failureScreenshotHash: string | null; alertIncidentId: string | null; failureScreenshotIncidentId: string | null }>(
    `SELECT "alertFailureStreak","alertActive","failureScreenshotHash","alertIncidentId","failureScreenshotIncidentId" FROM "Service" WHERE id=$1`, [input.serviceId])).rows[0];
  if (!current) return null;
  let streak = current.alertFailureStreak;
  let active = current.alertActive;
  let event: AlertEvent | null = null;
  let enqueue = false;
  let incidentId = current.alertIncidentId;
  if (input.state === 'up') {
    streak = 0;
    if (active && input.alertOnRecovery) event = 'service.recovered';
    active = false;
  } else {
    streak += 1;
    const alertable = input.state === 'down' || input.alertOnDegraded;
    if (!active && streak >= Math.max(1, input.confirmations) && alertable) {
      event = input.state === 'down' ? 'service.down' : 'service.degraded';
      active = true;
      enqueue = true;
      incidentId = randomUUID();
    }
  }
  await db.query(`UPDATE "Service" SET "alertFailureStreak"=$2,"alertActive"=$3,"alertIncidentId"=$4,
    "failureScreenshotRequestedIncidentId"=CASE WHEN $5 THEN $4::uuid WHEN NOT $3 THEN NULL ELSE "failureScreenshotRequestedIncidentId" END WHERE id=$1`, [input.serviceId, streak, active, incidentId, enqueue]);
  return event && incidentId ? { event, incidentId, enqueueFailureScreenshot: enqueue, failureScreenshotHash: current.failureScreenshotIncidentId === incidentId ? current.failureScreenshotHash : null } : null;
}
