import type { AlertDestinationSummary, DashboardAttributes } from '@stakeout/core';
import { MonitoredService } from './monitored-service.model';

export class Dashboard implements Omit<DashboardAttributes, 'created_at' | 'updated_at' | 'public'> {
  id = '';
  name = '';
  monitoring_enabled = true;
  check_interval_seconds = 60;
  screenshots_enabled = true;
  screenshot_interval_seconds = 60;
  hourly_retention_days: number | null = 14;
  daily_retention_days: number | null = null;
  availability_retention_days: number | null = null;
  isPublic = true;
  alert_confirmations = 2;
  alert_on_degraded = true;
  alert_on_recovery = true;
  alert_destinations: AlertDestinationSummary[] = [];
  alert_destination_ids: string[] = [];
  services: MonitoredService[] = [];
  created_at: string | null = null;
  updated_at: string | null = null;
}

export function normalizeDashboard(raw: Partial<Dashboard> & { public?: boolean }): Dashboard {
  const dashboard = Object.assign(new Dashboard(), raw);
  dashboard.isPublic = raw.public ?? raw.isPublic ?? true;
  dashboard.alert_confirmations = raw.alert_confirmations ?? dashboard.alert_confirmations;
  dashboard.alert_on_degraded = raw.alert_on_degraded ?? true;
  dashboard.alert_on_recovery = raw.alert_on_recovery ?? true;
  dashboard.alert_destinations = raw.alert_destinations ?? [];
  dashboard.alert_destination_ids = dashboard.alert_destinations.map(destination => destination.id);
  return dashboard;
}
