import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ServiceService } from './service.service';
import { DashboardService } from './dashboard.service';
import { Dashboard } from '../models/dashboard.model';
import { MonitoredService } from '../models/monitored-service.model';

describe('flat metadata API contracts', () => {
  let http: HttpTestingController;
  beforeEach(() => {
    TestBed.configureTestingModule({providers:[provideHttpClient(),provideHttpClientTesting()]});
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  it('requests bounded, explicitly selected metadata and consumes the paginated envelope', () => {
    const dashboard = Object.assign(new Dashboard(),{id:'d'}); const api = TestBed.inject(ServiceService);
    let received: MonitoredService[] = [];
    api.index(dashboard,true,'name','asc',{ids:['service-101','service-102']}).subscribe(rows => {received = rows;});
    const request = http.expectOne(request => request.url === '/dashboards/d/services');
    expect(request.request.params.get('ids')).toBe('service-101,service-102'); expect(request.request.params.get('limit')).toBe('100');
    expect(request.request.params.get('page')).toBe('1');
    request.flush({services:[{id:'service-101',name:'API'}],pagination:{page:1,limit:100,total:1,total_pages:1}});
    expect(received[0]).toBeInstanceOf(MonitoredService); expect(received[0].id).toBe('service-101');
  });

  it('normalizes a legacy bare service array into MonitoredService rows', () => {
    const dashboard = Object.assign(new Dashboard(),{id:'d'}); const api = TestBed.inject(ServiceService);
    let received: MonitoredService[] = [];
    api.index(dashboard,false).subscribe(rows => {received = rows;});
    http.expectOne(request => request.url === '/dashboards/d/services').flush([{id:'legacy',name:'Legacy'}]);
    expect(received).toHaveLength(1); expect(received[0]).toBeInstanceOf(MonitoredService); expect(received[0].id).toBe('legacy');
  });

  it('sends flat writable fields without old image bytes or metadata', () => {
    const dashboard = Object.assign(new Dashboard(),{id:'d',name:'Private',isPublic:false});
    const service = Object.assign(new MonitoredService(),{id:'s',name:'API',host:'example.test'});
    TestBed.inject(ServiceService).update(dashboard,service).subscribe();
    const serviceRequest = http.expectOne('/dashboards/d/services/s');
    expect(serviceRequest.request.body.name).toBe('API'); expect(serviceRequest.request.body.service).toBeUndefined();
    expect(serviceRequest.request.body.screenshot).toBeUndefined(); expect(serviceRequest.request.body.id).toBeUndefined(); serviceRequest.flush(service);
    TestBed.inject(DashboardService).update(dashboard).subscribe();
    const dashboardRequest = http.expectOne('/dashboards/d');
    expect(dashboardRequest.request.body.public).toBe(false); expect(dashboardRequest.request.body.dashboard).toBeUndefined();
    expect(dashboardRequest.request.body.id).toBeUndefined(); expect(dashboardRequest.request.body.created_at).toBeUndefined(); dashboardRequest.flush(dashboard);
  });
});
