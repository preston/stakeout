import { Service } from '@angular/core';
import { HttpParams } from '@angular/common/http';
import { BaseService } from './base.service';
import { Dashboard, normalizeDashboard } from '../models/dashboard.model';
import { map } from 'rxjs';

@Service()
export class DashboardService extends BaseService {
  static readonly PATH = '/dashboards';

  url(): string {
    return this.backendService.url + DashboardService.PATH;
  }

  index(cache = true, sort = 'priority', order = 'desc') {
    const params = new HttpParams().set('sort', sort).set('order', order);
    return this.http.get<Dashboard[]>(this.url(), {
      headers: this.headers(),
      params,
    }).pipe(map(rows => rows.map(row => normalizeDashboard(row))));
  }

  get(id: string) {
    return this.http.get<Dashboard>(`${this.url()}/${id}`, {
      headers: this.headers(),
    }).pipe(map(row => normalizeDashboard(row)));
  }

  create(dashboard: Dashboard) {
    return this.http.post<Dashboard>(this.url(), this.payload(dashboard), {
      headers: this.headers(),
    }).pipe(map(row => normalizeDashboard(row)));
  }

  update(dashboard: Dashboard, linkDestinations = false) {
    return this.http.put<Dashboard>(`${this.url()}/${dashboard.id}`, this.payload(dashboard, linkDestinations), {
      headers: this.headers(),
    }).pipe(map(row => normalizeDashboard(row)));
  }

  private payload(dashboard: Dashboard, linkDestinations = false) {
    const { name, monitoring_enabled, check_interval_seconds, screenshots_enabled, screenshot_interval_seconds,
      hourly_retention_days, daily_retention_days, availability_retention_days, alert_confirmations, alert_on_degraded,
      alert_on_recovery, isPublic, alert_destination_ids } = dashboard;
    return { name, monitoring_enabled, check_interval_seconds, screenshots_enabled, screenshot_interval_seconds,
      hourly_retention_days, daily_retention_days, availability_retention_days, alert_confirmations, alert_on_degraded,
      alert_on_recovery, public: isPublic, ...(linkDestinations ? { alert_destination_ids } : {}) };
  }

  delete(dashboard: Dashboard) {
    return this.http.delete<Dashboard>(`${this.url()}/${dashboard.id}`, {
      headers: this.headers(),
    });
  }
}
