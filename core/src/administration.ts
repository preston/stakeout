import type { AlertDestinationSummary, HistoryPagination } from './history.js';

export type AlertKind = 'webhook' | 'slack' | 'discord' | 'zulip' | 'email';
export interface AlertDestinationDto extends AlertDestinationSummary {
  config: Record<string, unknown>;
  secrets: { url: boolean; apiKey: boolean };
  created_at: string;
  updated_at: string;
}
export interface AlertDestinationInput { name: string; kind: AlertKind; enabled: boolean; config: Record<string, unknown>; }
export interface AlertDeliveryDto {
  id: string; eventId: string; incidentId: string; serviceId: string; dashboardId: string;
  destinationId: string | null; destinationName: string | null; event: string;
  status: 'pending' | 'running' | 'delivered' | 'expired' | 'cancelled' | 'failed'; attempt: number;
  nextAttemptAt: string | null; deadline: string; lastError: string | null; deliveredAt: string | null; createdAt: string;
}
export interface AlertDeliveryListResponse { deliveries: AlertDeliveryDto[]; pagination: HistoryPagination; }
export interface WorkerHealthDetails {
  status: 'ok' | 'unhealthy'; generatedAt: string;
  workers: Array<{id: string; hostname: string; pid: number; heartbeatAt: string; schedulerSucceededAt: string | null;
    monitoringSchedulerSucceededAt: string | null; startedAt: string; stoppedAt: string | null; healthy: boolean}>;
  overdueChecks: {count: number; oldestDueAt: string | null}; reasons: string[];
}
export interface ServerJobDto {
  id: string; jobType: string; status: string; progressPct: number; totalItems: number; processedItems: number;
  currentStep: number; totalSteps: number; payload: Record<string, unknown>; result: Record<string, unknown> | null;
  errorMessage: string | null; availableAt: string; attempt: number; maxAttempts: number; priority: number;
  lockedBy: string | null; startedAt: string | null; completedAt: string | null; createdAt: string; updatedAt: string;
  createdByUserId: string | null; scheduleId: string | null;
}
export interface JobTypeDto {jobType: string; name: string; description: string; defaultPayload: Record<string, unknown>;}
export interface JobListResponse {jobs: ServerJobDto[]; stats: Record<string,number>; availableTypes: JobTypeDto[];}
export interface JobScheduleDto {
  id: string; name: string; description: string | null; jobType: string; payload: Record<string,unknown>;
  frequency: 'every_minute' | 'hourly' | 'daily'; minuteOfHour: number; hourOfDay: number; summary: string;
  enabled: boolean; nextRunAt: string | null; lastRunAt: string | null; createdAt: string; updatedAt: string;
}
export interface JobTriggerInput {jobType: string; payload?: Record<string,unknown>; idempotencyKey?: string;}
export interface JobScheduleInput {name: string; description?: string | null; jobType: string; payload: Record<string,unknown>;
  frequency: JobScheduleDto['frequency']; minuteOfHour: number; hourOfDay: number; enabled: boolean;}
export interface MaintenanceReportDto {
  generatedAt: string; tables: Array<{name: string; bytes: number; estimatedRows: number; rows: number | null}>;
  screenshots: {servicesWithScreenshots: number; httpBytes: number; previewBytes: number; failureBytes: number; failurePreviewBytes: number; totalBytes: number};
  dashboards: Array<{id: string; name: string | null; services: number; closedIntervals: number; aggregates: number;
    hourlyRetentionDays: number | null; dailyRetentionDays: number | null; availabilityRetentionDays: number | null; pruneLagging: boolean}>;
  checkQueue: Array<{kind: string; status: string; count: number}>;
  serverJobs: {byStatus: Record<string,number>; oldestRunningStartedAt: string | null};
}
