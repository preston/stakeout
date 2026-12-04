// Author: Preston Lee

import type { Dashboard, Service } from '@prisma/client';
import type { Request } from 'express';
import type { AlertDestinationSummary, DashboardAttributes, DashboardDto, ServiceAttributes, ServiceDto } from '@stakeout/core';
import { PREVIEW_FILENAME } from '../screenshots.ts';

export type ServiceMetadata = Omit<Service, 'httpScreenshot' | 'httpScreenshotPreview' | 'failureScreenshot' | 'failureScreenshotPreview'>;

export function dashboardAttributes(dashboard: Dashboard): DashboardAttributes {
  return {
    id: dashboard.id,
    name: dashboard.name,
    created_at: dashboard.createdAt.toISOString(),
    updated_at: dashboard.updatedAt.toISOString(),
    monitoring_enabled: dashboard.monitoringEnabled,
    check_interval_seconds: dashboard.checkIntervalSeconds,
    screenshots_enabled: dashboard.screenshotsEnabled,
    screenshot_interval_seconds: dashboard.screenshotIntervalSeconds,
    hourly_retention_days: dashboard.hourlyRetentionDays,
    daily_retention_days: dashboard.dailyRetentionDays,
    availability_retention_days: dashboard.availabilityRetentionDays,
    public: dashboard.isPublic,
    alert_confirmations: dashboard.alertConfirmations,
    alert_on_degraded: dashboard.alertOnDegraded,
    alert_on_recovery: dashboard.alertOnRecovery,
  };
}

export function withDestinations(attributes: DashboardAttributes, destinations: AlertDestinationSummary[]): DashboardAttributes {
  return { ...attributes, alert_destinations: destinations };
}

function absoluteUrl(request: Request, path: string): string {
  return `${request.protocol}://${request.host}${path}`;
}

export function dashboardDto(dashboard: Dashboard, request: Request): DashboardDto {
  const path = `/dashboards/${dashboard.id}`;
  return { ...dashboardAttributes(dashboard), path, url: absoluteUrl(request, path) };
}

export function serviceAttributes(service: ServiceMetadata): ServiceAttributes {
  return {
    id: service.id,
    dashboard_id: service.dashboardId,
    name: service.name,
    host: service.host,
    port: service.port,
    http: service.http,
    https: service.https,
    http_path: service.httpPath,
    http_path_last: service.httpPathLast,
    https_path_last: service.httpsPathLast,
    body_assert_kind: service.bodyAssertKind as ServiceAttributes['body_assert_kind'],
    body_assert_expression: service.bodyAssertExpression,
    body_assert_expected: service.bodyAssertExpected,
    body_assert_last: service.bodyAssertLast,
    http_preview: service.httpPreview,
    checked_at: service.checkedAt?.toISOString() ?? null,
    created_at: service.createdAt.toISOString(),
    updated_at: service.updatedAt.toISOString(),
  };
}

export const SERVICE_IMAGE_OMIT = { httpScreenshot: true, httpScreenshotPreview: true, failureScreenshot: true, failureScreenshotPreview: true } as const;

export function serviceDto(service: ServiceMetadata, request: Request): ServiceDto {
  const path = `/dashboards/${service.dashboardId}/services/${service.id}`;
  const image = (hash: string, captured: Date | null, failed = false) => ({
    preview_url: absoluteUrl(request, `${path}/screenshots/v2/${hash}/${PREVIEW_FILENAME}`),
    original_url: absoluteUrl(request, `${path}/screenshots/v2/${hash}/original.png`),
    captured_at: captured?.toISOString() ?? null,
    last_attempt_at: (failed ? service.failureScreenshotAt : service.screenshotCheckedAt)?.toISOString() ?? null,
    last_error: failed ? null : service.screenshotLastError,
    stale: !captured || (!failed && (!!service.screenshotLastError || (!!service.screenshotCheckedAt && service.screenshotCheckedAt > captured))),
  });
  return { ...serviceAttributes(service), path, url: absoluteUrl(request, path),
    screenshot_status: { last_attempt_at: service.screenshotCheckedAt?.toISOString() ?? null, last_error: service.screenshotLastError },
    screenshot: service.httpScreenshotHash ? image(service.httpScreenshotHash, service.screenshotCapturedAt) : null,
    failure_screenshot: service.failureScreenshotHash && service.failureScreenshotIncidentId && service.failureScreenshotIncidentId === service.alertIncidentId
      ? { ...image(service.failureScreenshotHash, service.failureScreenshotAt, true), incident_id: service.failureScreenshotIncidentId } : null,
  };
}
