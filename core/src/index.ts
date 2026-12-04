// Author: Preston Lee

/** Public JSON attributes shared by the browser and HTTP API. */
export interface DashboardAttributes extends Partial<import('./history.js').DashboardMonitoringSettings>, Partial<import('./history.js').DashboardAlertSettings> {
  id: string;
  name: string | null;
  created_at: string;
  updated_at: string;
}

export interface DashboardDto extends DashboardAttributes {
  path: string;
  url: string;
}

export interface ServiceAttributes {
  id: string;
  dashboard_id: string | null;
  name: string;
  host: string;
  port: number;
  http: boolean | null;
  https: boolean | null;
  http_path: string;
  http_path_last: boolean | null;
  https_path_last: boolean | null;
  body_assert_kind: 'text' | 'jsonpath' | 'xquery' | null;
  body_assert_expression: string | null;
  body_assert_expected: string | null;
  body_assert_last: boolean | null;
  http_preview: boolean | null;
  checked_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ServiceDto extends ServiceAttributes {
  screenshot?: ScreenshotDto | null;
  screenshot_status?: { last_attempt_at: string | null; last_error: string | null };
  failure_screenshot?: (ScreenshotDto & { incident_id: string }) | null;
  path: string;
  url: string;
}

export interface ScreenshotDto {
  preview_url: string;
  original_url: string;
  captured_at: string | null;
  last_attempt_at: string | null;
  last_error: string | null;
  stale: boolean;
}

export type ServiceMutationDto = ServiceDto;
export interface ServiceListResponse { services: ServiceDto[]; pagination: import('./history.js').HistoryPagination; }

export interface StatusDto {
  message: string;
  server: { datetime: string };
  database: { datetime: string };
}

export type ValidationErrors = Record<string, string[]>;

export * from './account.js';
export * from './history.js';
export * from './privileges.js';
export * from './rbac.js';
export * from './service-url.js';
export * from './administration.js';
