import type { JobTypeDto as JobType, ServerJobDto as ServerJob, JobListResponse as JobList, JobScheduleDto as Schedule } from '@stakeout/core';
// Author: Preston Lee

import { FormsModule } from '@angular/forms';
import { DatePipe, JsonPipe } from '@angular/common';
import { Component, DestroyRef, OnInit, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { API_URL } from '../../core/services/auth.service';
import { apiErrorMessage } from '../../core/utils/api-error.util';

const emptySchedule = () => ({ name: '', description: '', jobType: 'history.prune', frequency: 'daily' as Schedule['frequency'], minuteOfHour: 0, hourOfDay: 2, enabled: true, payload: '{\n  "batchSize": 1000\n}' });

@Component({ selector: 'app-system-jobs', imports: [DatePipe, JsonPipe, FormsModule], templateUrl: './jobs.component.html' })
export class JobsComponent implements OnInit {
  private readonly http = inject(HttpClient);
  private readonly destroyRef = inject(DestroyRef);
  readonly tab = signal<'runs' | 'schedules'>('runs');
  readonly jobs = signal<ServerJob[]>([]);
  readonly stats = signal<Record<string, number>>({});
  readonly types = signal<JobType[]>([]);
  readonly schedules = signal<Schedule[]>([]);
  readonly statusFilter = signal('');
  readonly selectedJobId = signal<string | null>(null);
  readonly selected = signal<ServerJob | null>(null);
  readonly triggerType = signal('');
  readonly triggerPayload = signal('{\n  "batchSize": 1000\n}');
  readonly scheduleDraft = signal(emptySchedule());
  readonly editingScheduleId = signal<string | null>(null);
  readonly pruneStatuses = signal<string[]>(['completed', 'failed', 'cancelled']);
  readonly pruneBefore = signal('');
  readonly pruneLimit = signal(0);
  readonly error = signal('');
  readonly message = signal('');
  readonly busy = signal(false);
  private refreshing = false;

  constructor() {
    const timer = setInterval(() => void this.refresh(false), 5000);
    this.destroyRef.onDestroy(() => clearInterval(timer));
  }

  ngOnInit(): void { void this.refresh(true); }

  select(job: ServerJob): void {
    this.selectedJobId.set(job.id);
    this.selected.set(job);
  }

  async refresh(showErrors: boolean): Promise<void> {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      const query = this.statusFilter() ? `?status=${encodeURIComponent(this.statusFilter())}` : '';
      const [list, schedules] = await Promise.all([
        firstValueFrom(this.http.get<JobList>(`${API_URL}/system/jobs${query}`).pipe(takeUntilDestroyed(this.destroyRef))),
        firstValueFrom(this.http.get<Schedule[]>(`${API_URL}/system/job-schedules`).pipe(takeUntilDestroyed(this.destroyRef))),
      ]);
      if (this.destroyRef.destroyed) return;
      this.jobs.set(list.jobs); this.stats.set(list.stats); this.types.set(list.availableTypes); this.schedules.set(schedules);
      if (!list.availableTypes.some(type => type.jobType === this.triggerType()) && list.availableTypes[0]) this.chooseType(list.availableTypes[0].jobType);
      if (!this.editingScheduleId() && !list.availableTypes.some(type => type.jobType === this.scheduleDraft().jobType) && list.availableTypes[0]) this.chooseScheduleType(list.availableTypes[0].jobType);
      await this.keepSelection();
    } catch (error) { if (showErrors && !this.destroyRef.destroyed) this.error.set(apiErrorMessage(error)); }
    finally { this.refreshing = false; }
  }

  chooseType(jobType: string): void {
    this.triggerType.set(jobType);
    const type = this.types().find(item => item.jobType === jobType);
    this.triggerPayload.set(JSON.stringify(type?.defaultPayload ?? {}, null, 2));
  }

  chooseScheduleType(jobType: string): void {
    const type = this.types().find(item => item.jobType === jobType);
    this.scheduleDraft.update(draft => ({...draft, jobType, payload: JSON.stringify(type?.defaultPayload ?? {}, null, 2)}));
  }

  async trigger(): Promise<void> {
    const payload = this.parsePayload(this.triggerPayload());
    if (!payload) return;
    await this.run(async () => {
      const response = await firstValueFrom(this.http.post<{ job: ServerJob }>(`${API_URL}/system/jobs/trigger`, { jobType: this.triggerType(), payload }).pipe(takeUntilDestroyed(this.destroyRef)));
      this.message.set(`Queued ${response.job.jobType}.`);
      this.select(response.job);
      await this.refresh(true);
    });
  }

  async cancel(job: ServerJob): Promise<void> {
    await this.run(async () => {
      await firstValueFrom(this.http.post(`${API_URL}/system/jobs/${job.id}/cancel`, {}).pipe(takeUntilDestroyed(this.destroyRef)));
      this.message.set('Cancellation requested.');
      await this.refresh(true);
    });
  }

  togglePruneStatus(status: string, checked: boolean): void {
    const current = new Set(this.pruneStatuses());
    if (checked) current.add(status); else current.delete(status);
    this.pruneStatuses.set([...current]);
  }

  async prune(): Promise<void> {
    const before = this.pruneCutoff();
    if (this.pruneBefore() && !before) return;
    await this.run(async () => {
      await firstValueFrom(this.http.post(`${API_URL}/system/jobs/prune`, {
        statuses: this.pruneStatuses(), order: 'oldest', limit: Number(this.pruneLimit()) || 0,
        ...(before ? { before } : {}),
      }).pipe(takeUntilDestroyed(this.destroyRef)));
      this.message.set('Job history prune queued.');
      await this.refresh(true);
    });
  }

  resetSchedule(): void {
    this.editingScheduleId.set(null);
    this.scheduleDraft.set(emptySchedule());
    if (this.types()[0]) this.chooseScheduleType(this.types().find(type => type.jobType === this.scheduleDraft().jobType)?.jobType ?? this.types()[0].jobType);
  }

  editSchedule(schedule: Schedule): void {
    this.editingScheduleId.set(schedule.id);
    this.scheduleDraft.set({
      name: schedule.name, description: schedule.description ?? '', jobType: schedule.jobType, frequency: schedule.frequency,
      minuteOfHour: schedule.minuteOfHour, hourOfDay: schedule.hourOfDay, enabled: schedule.enabled, payload: JSON.stringify(schedule.payload, null, 2),
    });
  }

  async saveSchedule(): Promise<void> {
    const draft = this.scheduleDraft();
    const payload = this.parsePayload(draft.payload);
    if (!payload) return;
    const body = { ...draft, payload, description: draft.description || null };
    await this.run(async () => {
      const id = this.editingScheduleId();
      if (id) await firstValueFrom(this.http.patch(`${API_URL}/system/job-schedules/${id}`, body).pipe(takeUntilDestroyed(this.destroyRef)));
      else await firstValueFrom(this.http.post(`${API_URL}/system/job-schedules`, body).pipe(takeUntilDestroyed(this.destroyRef)));
      this.message.set(id ? 'Schedule updated.' : 'Schedule created.');
      this.editingScheduleId.set(null); this.scheduleDraft.set(emptySchedule());
      await this.refresh(true);
    });
  }

  async deleteSchedule(schedule: Schedule): Promise<void> {
    if (!window.confirm(`Delete schedule ${schedule.name}?`)) return;
    await this.run(async () => {
      await firstValueFrom(this.http.delete(`${API_URL}/system/job-schedules/${schedule.id}`).pipe(takeUntilDestroyed(this.destroyRef)));
      this.message.set('Schedule deleted.');
      await this.refresh(true);
    });
  }

  async runSchedule(schedule: Schedule): Promise<void> {
    await this.run(async () => {
      await firstValueFrom(this.http.post(`${API_URL}/system/job-schedules/${schedule.id}/run-now`, {}).pipe(takeUntilDestroyed(this.destroyRef)));
      this.message.set(`Queued ${schedule.name}.`);
      this.tab.set('runs');
      await this.refresh(true);
    });
  }

  private async keepSelection(): Promise<void> {
    const id = this.selectedJobId();
    if (!id) { this.selected.set(null); return; }
    const visible = this.jobs().find(job => job.id === id);
    if (visible) { this.selected.set(visible); return; }
    try {
      const job = await firstValueFrom(this.http.get<ServerJob>(`${API_URL}/system/jobs/${id}`).pipe(takeUntilDestroyed(this.destroyRef)));
      if (!this.destroyRef.destroyed && this.selectedJobId() === id) this.selected.set(job);
    } catch {
      if (this.selectedJobId() === id) { this.selectedJobId.set(null); this.selected.set(null); }
    }
  }

  private parsePayload(value: string): Record<string, unknown> | null {
    try {
      const payload = JSON.parse(value) as unknown;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        this.error.set('Payload must be a JSON object.');
        return null;
      }
      return payload as Record<string, unknown>;
    } catch {
      this.error.set('Payload must be JSON.');
      return null;
    }
  }

  private pruneCutoff(): string | null {
    if (!this.pruneBefore()) return null;
    const parsed = new Date(this.pruneBefore());
    if (Number.isNaN(parsed.getTime())) {
      this.error.set('Created before must be a valid date.');
      return null;
    }
    return parsed.toISOString();
  }

  private async run(action: () => Promise<void>): Promise<void> {
    this.busy.set(true); this.error.set(''); this.message.set('');
    try { await action(); }
    catch (error) { if (!this.destroyRef.destroyed) this.error.set(apiErrorMessage(error)); }
    finally { if (!this.destroyRef.destroyed) this.busy.set(false); }
  }
}
