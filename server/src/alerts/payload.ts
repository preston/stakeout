export type AlertEvent = 'service.down' | 'service.degraded' | 'service.recovered' | 'destination.test';

export interface AlertPayload {
  event: AlertEvent;
  event_id?: string;
  incident_id?: string;
  at: string;
  state: string | null;
  previous_state: string | null;
  reason: string | null;
  dashboard: { id: string; name: string | null };
  service: { id: string; name: string } | null;
  failure_screenshot_url?: string;
}

export function failureScreenshotUrl(publicUrl: string, dashboardId: string, serviceId: string, hash: string | null, isPublic: boolean): string | undefined {
  if (!isPublic || !hash) return undefined;
  const path = `/dashboards/${dashboardId}/services/${serviceId}/screenshots/v2/${hash}/original.png`;
  return publicUrl ? `${publicUrl.replace(/\/$/, '')}${path}` : path;
}

export function alertText(payload: AlertPayload): string {
  const name = payload.service?.name ?? payload.dashboard.name ?? 'Stakeout';
  if (payload.event === 'destination.test') return `Stakeout test alert for ${payload.dashboard.name ?? 'a destination'}.`;
  const reason = payload.reason ? ` (${payload.reason})` : '';
  if (payload.event === 'service.recovered') return `${name} recovered.`;
  return `${name} is ${payload.state}${reason}.`;
}
