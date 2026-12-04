import type { ServiceListResponse } from '@stakeout/core';
import { map } from 'rxjs';
import { Service } from '@angular/core';
import { HttpParams } from '@angular/common/http';
import { BaseService } from './base.service';
import { Dashboard } from '../models/dashboard.model';
import { MonitoredService } from '../models/monitored-service.model';
import { DashboardService } from './dashboard.service';

@Service()
export class ServiceService extends BaseService {
  static readonly PATH = '/services';

  url(dashboard: Dashboard): string {
    return (
      this.backendService.url +
      DashboardService.PATH +
      '/' +
      dashboard.id +
      ServiceService.PATH
    );
  }

  index(
    dashboard: Dashboard,
    screenshots: boolean,
    sort = 'name',
    order = 'desc',
    options: { ids?: string[]; text?: string; page?: number; limit?: number } = {}
  ) {
    let params = new HttpParams()
      .set('sort', sort)
      .set('order', order)
      .set('screenshots', screenshots ? 'urls' : 'false');
    if (options.ids) params = params.set('ids', options.ids.join(','));
    if (options.text) params = params.set('text', options.text);
    params = params.set('page', options.page ?? 1).set('limit', options.limit ?? 100);
    return this.http.get<ServiceListResponse | MonitoredService[]>(this.url(dashboard), {
      headers: this.headers(),
      params,
    }).pipe(map(response => {
      const rows = Array.isArray(response) ? response : response?.services;
      return (Array.isArray(rows) ? rows : []).map(service => Object.assign(new MonitoredService(), service));
    }));
  }

  create(dashboard: Dashboard, service: MonitoredService) {
    return this.http.post<MonitoredService>(
      this.url(dashboard),
      this.payload(service),
      { headers: this.headers() }
    );
  }

  update(dashboard: Dashboard, service: MonitoredService) {
    return this.http.put<MonitoredService>(
      `${this.url(dashboard)}/${service.id}`,
      this.payload(service),
      { headers: this.headers() }
    );
  }

  private payload(service: MonitoredService) {
    const { name, host, port, http, https, http_path, http_preview, body_assert_kind, body_assert_expression, body_assert_expected } = service;
    return {name,host,port,http,https,http_path,http_preview,body_assert_kind,body_assert_expression,body_assert_expected};
  }

  delete(dashboard: Dashboard, service: MonitoredService) {
    return this.http.delete<MonitoredService>(
      `${this.url(dashboard)}/${service.id}`,
      { headers: this.headers() }
    );
  }
}
