import type { MaintenanceReportDto as MaintenanceReport, ServerJobDto as ServerJob, WorkerHealthDetails, ServiceListResponse } from '@stakeout/core';
// Author: Preston Lee

import { Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { HttpClient } from '@angular/common/http';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { API_URL } from '../../core/services/auth.service';
import { apiErrorMessage } from '../../core/utils/api-error.util';

type DashboardUsage = MaintenanceReport['dashboards'][number];
interface ServiceHit { id: string; name: string; host: string }

type DashboardSort = 'name' | 'services' | 'closedIntervals' | 'aggregates' | 'pruneLagging';
const terminal = new Set(['completed', 'failed', 'cancelled']);
const dashboardPageSize = 25;
const suggestionLimit = 8;

@Component({ selector: 'app-maintenance', imports: [RouterLink], templateUrl: './maintenance.component.html' })
export class MaintenanceComponent implements OnInit {
  private readonly http = inject(HttpClient);
  private readonly destroyRef = inject(DestroyRef);
  readonly report = signal<MaintenanceReport | null>(null);
  readonly loading = signal(true);
  readonly workerHealth = signal<WorkerHealthDetails | null>(null);
  readonly workerHealthError = signal('');
  readonly busy = signal(false);
  readonly error = signal('');
  readonly message = signal('');
  readonly scope = signal<'all' | 'dashboard' | 'service'>('all');
  readonly dashboardId = signal('');
  readonly dashboardQuery = signal('');
  readonly dashboardOpen = signal(false);
  readonly serviceId = signal('');
  readonly serviceQuery = signal('');
  readonly serviceOpen = signal(false);
  readonly serviceHits = signal<ServiceHit[]>([]);
  readonly serviceSearching = signal(false);
  readonly olderThan = signal('');
  readonly dashboardSort = signal<DashboardSort>('name');
  readonly dashboardOrder = signal<'asc' | 'desc'>('asc');
  readonly dashboardPage = signal(1);
  readonly activeJob = signal<ServerJob | null>(null);
  private poll?: ReturnType<typeof setInterval>;
  private serviceTimer?: ReturnType<typeof setTimeout>;
  private readonly sortedDashboards = computed(() => {
    const rows = [...(this.report()?.dashboards ?? [])];
    const sort = this.dashboardSort();
    const direction = this.dashboardOrder() === 'asc' ? 1 : -1;
    rows.sort((left, right) => {
      const compared = sort === 'name'
        ? (left.name ?? '').localeCompare(right.name ?? '', undefined, { sensitivity: 'base' })
        : sort === 'pruneLagging'
          ? Number(left.pruneLagging) - Number(right.pruneLagging)
          : left[sort] - right[sort];
      return compared * direction || (left.name ?? '').localeCompare(right.name ?? '', undefined, { sensitivity: 'base' }) || left.id.localeCompare(right.id);
    });
    return rows;
  });
  readonly dashboardTotal = computed(() => this.sortedDashboards().length);
  readonly dashboardPageCount = computed(() => Math.max(1, Math.ceil(this.dashboardTotal() / dashboardPageSize)));
  readonly visibleDashboardPage = computed(() => Math.min(this.dashboardPage(), this.dashboardPageCount()));
  readonly pagedDashboards = computed(() => {
    const start = (this.visibleDashboardPage() - 1) * dashboardPageSize;
    return this.sortedDashboards().slice(start, start + dashboardPageSize);
  });
  readonly dashboardMatches = computed(() => {
    const query = this.dashboardQuery().trim().toLowerCase();
    const rows = this.report()?.dashboards ?? [];
    const matched = query
      ? rows.filter(dashboard => `${dashboard.name ?? ''} ${dashboard.id}`.toLowerCase().includes(query))
      : rows;
    return matched.slice(0, suggestionLimit);
  });

  constructor() {
    this.destroyRef.onDestroy(() => {
      if (this.poll) clearInterval(this.poll);
      if (this.serviceTimer) clearTimeout(this.serviceTimer);
    });
  }
  ngOnInit(): void { void this.load(); }

  async load(): Promise<void> {
    this.loading.set(true);
    void this.loadWorkerHealth();
    try {
      const report = await firstValueFrom(this.http.get<MaintenanceReport>(`${API_URL}/system/maintenance/report`).pipe(takeUntilDestroyed(this.destroyRef)));
      this.report.set(report);
      this.dashboardPage.set(1);
    } catch (error) { if (!this.destroyRef.destroyed) this.error.set(apiErrorMessage(error)); }
    finally { if (!this.destroyRef.destroyed) this.loading.set(false); }
  }

  private async loadWorkerHealth(): Promise<void> {
    this.workerHealthError.set('');
    try {
      const health = await firstValueFrom(this.http.get<WorkerHealthDetails>(`${API_URL}/system/health`).pipe(takeUntilDestroyed(this.destroyRef)));
      this.workerHealth.set(health);
    } catch (error) { if (!this.destroyRef.destroyed) { this.workerHealth.set(null); this.workerHealthError.set(apiErrorMessage(error)); } }
  }

  bytes(value: number): string {
    if (value < 1024) return `${value} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let size = value / 1024;
    let index = 0;
    while (size >= 1024 && index < units.length - 1) { size /= 1024; index += 1; }
    return `${size >= 10 ? size.toFixed(0) : size.toFixed(1)} ${units[index]}`;
  }

  retention(days: number | null): string { return days === null ? 'Keep' : `${days}d`; }

  checkCardClass(status: string, count: number): string {
    return `card h-100${count > 0 && status === 'pending' ? ' text-bg-warning' : ''}`;
  }

  jobCardClass(status: string, count: number): string {
    if (!count) return 'card h-100';
    const tone: Record<string, string> = {
      pending: ' text-bg-secondary', running: ' text-bg-primary', completed: ' text-bg-success', failed: ' text-bg-danger', cancelled: ' text-bg-secondary',
    };
    return `card h-100${tone[status] ?? ''}`;
  }

  sortMark(column: DashboardSort): string {
    if (this.dashboardSort() !== column) return '';
    return this.dashboardOrder() === 'asc' ? '↑' : '↓';
  }

  sortDashboards(column: DashboardSort): void {
    if (this.dashboardSort() === column) this.dashboardOrder.update(order => order === 'asc' ? 'desc' : 'asc');
    else {
      this.dashboardSort.set(column);
      this.dashboardOrder.set(column === 'name' ? 'asc' : 'desc');
    }
    this.dashboardPage.set(1);
  }

  setDashboardPage(page: number): void {
    this.dashboardPage.set(Math.min(Math.max(1, page), this.dashboardPageCount()));
  }

  setScope(value: 'all' | 'dashboard' | 'service'): void {
    this.scope.set(value);
    this.dashboardId.set('');
    this.dashboardQuery.set('');
    this.dashboardOpen.set(false);
    this.clearService();
  }

  dashboardQueryChanged(value: string): void {
    this.dashboardQuery.set(value);
    this.dashboardOpen.set(true);
    const selected = (this.report()?.dashboards ?? []).find(dashboard => dashboard.id === this.dashboardId());
    if (!selected || value !== (selected.name || 'Untitled')) {
      this.dashboardId.set('');
      this.clearService();
    }
  }

  chooseDashboard(dashboard: DashboardUsage): void {
    if (this.dashboardId() !== dashboard.id) this.clearService();
    this.dashboardId.set(dashboard.id);
    this.dashboardQuery.set(dashboard.name || 'Untitled');
    this.dashboardOpen.set(false);
  }

  closeDashboardSoon(): void { setTimeout(() => { if (!this.destroyRef.destroyed) this.dashboardOpen.set(false); }, 150); }

  serviceQueryChanged(value: string): void {
    this.serviceQuery.set(value);
    this.serviceId.set('');
    this.serviceOpen.set(true);
    if (this.serviceTimer) clearTimeout(this.serviceTimer);
    const dashboardId = this.dashboardId();
    const query = value.trim();
    if (!dashboardId || !query) { this.serviceHits.set([]); this.serviceSearching.set(false); return; }
    this.serviceSearching.set(true);
    this.serviceTimer = setTimeout(() => { void this.searchServices(dashboardId, query); }, 200);
  }

  chooseService(service: ServiceHit): void {
    this.serviceId.set(service.id);
    this.serviceQuery.set(service.name);
    this.serviceOpen.set(false);
  }

  closeServiceSoon(): void { setTimeout(() => { if (!this.destroyRef.destroyed) this.serviceOpen.set(false); }, 150); }

  async pruneHistory(): Promise<void> {
    const raw = this.olderThan();
    const parsed = raw ? new Date(raw) : null;
    if (!parsed || Number.isNaN(parsed.getTime())) { this.error.set('Choose a date to prune history older than.'); return; }
    if (parsed.getTime() > Date.now()) { this.error.set('Choose a date that is not in the future.'); return; }
    if (!window.confirm(`Delete history older than ${parsed.toLocaleString()}?`)) return;
    await this.enqueue('/system/maintenance/actions/prune-history', { olderThan: parsed.toISOString() });
  }

  async clearScreenshots(): Promise<void> {
    const scope = this.scope();
    const body = scope === 'dashboard' ? { scope, dashboardId: this.dashboardId() } : scope === 'service' ? { scope, serviceId: this.serviceId() } : { scope };
    if ((scope === 'dashboard' && !this.dashboardId()) || (scope === 'service' && !this.serviceId())) {
      this.error.set(scope === 'service' ? 'Choose a dashboard, then a service.' : 'Choose a dashboard.');
      return;
    }
    if (!window.confirm('Remove stored screenshot bytes for this scope?')) return;
    await this.enqueue('/system/maintenance/actions/clear-screenshots', body);
  }

  cancelJob(): void {
    const job = this.activeJob();
    if (!job || terminal.has(job.status)) return;
    this.busy.set(true);
    void firstValueFrom(this.http.post<ServerJob>(`${API_URL}/system/jobs/${job.id}/cancel`, {}).pipe(takeUntilDestroyed(this.destroyRef)))
      .then(updated => this.activeJob.set(updated))
      .catch(error => this.error.set(apiErrorMessage(error)))
      .finally(() => this.busy.set(false));
  }

  private clearService(): void {
    this.serviceId.set('');
    this.serviceQuery.set('');
    this.serviceHits.set([]);
    this.serviceOpen.set(false);
    this.serviceSearching.set(false);
    if (this.serviceTimer) clearTimeout(this.serviceTimer);
  }

  private async searchServices(dashboardId: string, query: string): Promise<void> {
    try {
      const rows = await firstValueFrom(this.http.get<ServiceListResponse>(`${API_URL}/dashboards/${dashboardId}/services`, {
        params: { text: query, screenshots: 'false', sort: 'name', order: 'asc', limit: suggestionLimit },
      }).pipe(takeUntilDestroyed(this.destroyRef)));
      if (this.dashboardId() === dashboardId && this.serviceQuery().trim() === query) this.serviceHits.set(rows.services.slice(0, suggestionLimit));
    } catch { if (!this.destroyRef.destroyed) this.serviceHits.set([]); }
    finally { if (!this.destroyRef.destroyed) this.serviceSearching.set(false); }
  }

  private async enqueue(path: string, body: unknown): Promise<void> {
    this.busy.set(true); this.error.set(''); this.message.set('');
    try {
      const response = await firstValueFrom(this.http.post<{ job: ServerJob }>(`${API_URL}${path}`, body).pipe(takeUntilDestroyed(this.destroyRef)));
      this.activeJob.set(response.job);
      this.message.set(`Started ${response.job.jobType}.`);
      this.watch(response.job.id);
    } catch (error) { if (!this.destroyRef.destroyed) this.error.set(apiErrorMessage(error)); }
    finally { if (!this.destroyRef.destroyed) this.busy.set(false); }
  }

  private watch(id: string): void {
    if (this.poll) clearInterval(this.poll);
    this.poll = setInterval(() => {
      void firstValueFrom(this.http.get<ServerJob>(`${API_URL}/system/jobs/${id}`)).then(job => {
        if (this.destroyRef.destroyed) return;
        this.activeJob.set(job);
        if (terminal.has(job.status) && this.poll) {
          clearInterval(this.poll); this.poll = undefined;
          if (job.status === 'failed') this.error.set(job.errorMessage || 'The job failed.');
          else if (job.status === 'cancelled') this.message.set('Cancelled.');
          else if (job.result?.['pending'] === true) this.message.set('Finished with work still remaining.');
          else this.message.set('Finished.');
          void this.load();
        }
      }).catch(() => undefined);
    }, 2000);
  }
}
