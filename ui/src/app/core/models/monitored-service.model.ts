import type { ServiceAttributes, ServiceDto } from '@stakeout/core';

export class MonitoredService implements Omit<ServiceAttributes, 'created_at' | 'updated_at'> {
  dashboard_id: string | null = null;
  id = '';
  name = '';
  host = '';
  port = 0;
  http = false;
  https = false;
  http_path = '';
  http_path_last = true;
  https_path_last = true;
  body_assert_kind: 'text' | 'jsonpath' | 'xquery' | null = null;
  body_assert_expression: string | null = null;
  body_assert_expected: string | null = null;
  body_assert_last: boolean | null = null;
  http_preview = false;
  screenshot: ServiceDto['screenshot'] = null;
  screenshot_status: ServiceDto['screenshot_status'];
  failure_screenshot: ServiceDto['failure_screenshot'] = null;

  checked_at: string | null = null;

  created_at: string | null = null;
  updated_at: string | null = null;
}
