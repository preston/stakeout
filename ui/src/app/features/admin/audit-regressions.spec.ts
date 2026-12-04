import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import type { AccessGroupDto, AlertDestinationDto } from '@stakeout/core';
import { GroupsComponent } from './groups.component';
import { JobsComponent } from './jobs.component';
import { AlertsComponent } from './alerts.component';
import { MaintenanceComponent } from './maintenance.component';

const settle = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
const group = (id: string): AccessGroupDto => ({id, name:id, description:null, scimManaged:false, isActive:true, memberCount:1, createdAt:'', updatedAt:''});
const destination: AlertDestinationDto = {id:'destination', name:'Local receiver', kind:'webhook', enabled:true, config:{}, secrets:{url:true,apiKey:false}, created_at:'', updated_at:''};

describe('administrative audit regressions', () => {
  let http: HttpTestingController;
  beforeEach(() => {
    TestBed.configureTestingModule({providers:[provideHttpClient(), provideHttpClientTesting(), provideRouter([])]});
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  it('discards out-of-order group membership and refuses actions on another group', async () => {
    const fixture = TestBed.createComponent(GroupsComponent); fixture.detectChanges();
    const component = fixture.componentInstance;
    http.expectOne('/rbac/groups').flush([group('a'),group('b')]); http.expectOne('/admin/users').flush([]); await settle();
    component.select(group('a'));
    const first = http.expectOne(request => request.url === '/rbac/memberships' && request.params.get('groupId') === 'a');
    component.select(group('b')); expect(component.members()).toEqual([]);
    http.expectOne(request => request.url === '/rbac/memberships' && request.params.get('groupId') === 'b').flush([{id:'b-member', groupId:'b', userId:'u', username:'b-user', displayName:'B', isActive:true}]); await settle();
    first.flush([{id:'a-member',groupId:'a',userId:'u',username:'a-user',displayName:'A',isActive:true}]); await settle();
    expect(component.members().map(member => member.id)).toEqual(['b-member']);
    await component.removeMember({id:'a-member',groupId:'a',userId:'u',username:'a-user',displayName:'A',isActive:true});
    http.expectNone('/rbac/memberships/a-member');
  });

  it('reconciles asynchronous job options and initializes matching payloads', async () => {
    const fixture = TestBed.createComponent(JobsComponent); fixture.detectChanges();
    const component = fixture.componentInstance;
    http.expectOne('/system/jobs').flush({jobs:[],stats:{},availableTypes:[
      {jobType:'screenshots.clear',name:'Clear images',description:'',defaultPayload:{scope:'all'}},
      {jobType:'history.prune',name:'Prune',description:'',defaultPayload:{batchSize:75}},
    ]});
    http.expectOne('/system/job-schedules').flush([]); await settle(); fixture.detectChanges(); await settle(); fixture.detectChanges();
    const select = fixture.nativeElement.querySelector('#jobs-trigger-type') as HTMLSelectElement;
    expect(select.value).toBe(component.triggerType());
    expect(component.triggerType()).toBe('screenshots.clear'); expect(JSON.parse(component.triggerPayload())).toEqual({scope:'all'});
    select.value = 'history.prune'; select.dispatchEvent(new Event('change')); fixture.detectChanges();
    expect(JSON.parse(component.triggerPayload())).toEqual({batchSize:75});
    component.tab.set('schedules'); fixture.detectChanges(); await settle(); fixture.detectChanges();
    const schedule = fixture.nativeElement.querySelector('#schedule-type') as HTMLSelectElement;
    expect(schedule.value).toBe('history.prune');
    schedule.value = 'screenshots.clear'; schedule.dispatchEvent(new Event('change')); fixture.detectChanges();
    expect(component.scheduleDraft().jobType).toBe('screenshots.clear'); expect(JSON.parse(component.scheduleDraft().payload)).toEqual({scope:'all'});
  });

  it('edits stored destination secrets without reading them and duplicates on the server', async () => {
    const fixture = TestBed.createComponent(AlertsComponent); fixture.detectChanges();
    const component = fixture.componentInstance;
    http.expectOne('/admin/alert-destinations').flush([destination]);
    http.expectOne('/admin/alert-destinations/capabilities').flush({smtp:false});
    http.expectOne(request => request.url === '/admin/alert-deliveries').flush({deliveries:[],pagination:{page:1,limit:100,total:0,total_pages:0}});
    await settle(); component.select(destination); fixture.detectChanges();
    expect(component.draft().url).toBe(''); expect(component.alertForm.url().invalid()).toBe(false);
    expect(fixture.nativeElement.textContent).toContain('URL stored. Leave blank');
    const copying = component.duplicate();
    const request = http.expectOne('/admin/alert-destinations/destination/duplicate');
    expect(request.request.body).toEqual({name:'Local receiver (copy)'});
    const copy = {...destination,id:'copy',name:'Local receiver (copy)'}; request.flush(copy); await settle();
    http.expectOne('/admin/alert-destinations').flush([destination,copy]);
    http.expectOne('/admin/alert-destinations/capabilities').flush({smtp:false}); await copying;
    expect(component.selectedId()).toBe('copy'); expect(component.draft().url).toBe('');
    component.draft.update(draft => ({...draft,kind:'slack'})); fixture.detectChanges();
    expect(component.alertForm.url().invalid()).toBe(true);
  });

  it('shows durable delivery attempts, stable event IDs, outcomes and errors', async () => {
    const fixture = TestBed.createComponent(AlertsComponent); fixture.detectChanges();
    http.expectOne('/admin/alert-destinations').flush([]); http.expectOne('/admin/alert-destinations/capabilities').flush({smtp:false});
    http.expectOne(request => request.url === '/admin/alert-deliveries').flush({deliveries:[{id:'delivery',eventId:'stable-event',incidentId:'incident',serviceId:'service',dashboardId:'dashboard',destinationId:null,destinationName:null,event:'service.down',status:'expired',attempt:12,nextAttemptAt:null,deadline:'2026-12-01T12:00:00Z',lastError:'Receiver unavailable',deliveredAt:null,createdAt:'2026-11-30T12:00:00Z'}],pagination:{page:1,limit:100,total:1,total_pages:1}});
    await settle(); fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('stable-event'); expect(fixture.nativeElement.textContent).toContain('expired');
    expect(fixture.nativeElement.textContent).toContain('Receiver unavailable'); expect(fixture.nativeElement.textContent).toContain('Deleted destination');
  });

  it('shows stale worker and scheduling diagnostics independently of database reports', async () => {
    const fixture = TestBed.createComponent(MaintenanceComponent); fixture.detectChanges();
    http.expectOne('/system/maintenance/report').flush({generatedAt:'',tables:[],screenshots:{servicesWithScreenshots:0,totalBytes:0},dashboards:[],checkQueue:[],serverJobs:{byStatus:{},oldestRunningStartedAt:null}});
    http.expectOne('/system/health').flush({status:'unhealthy',generatedAt:'',workers:[{id:'worker',hostname:'host',pid:42,heartbeatAt:'2026-12-01T12:00:00Z',schedulerSucceededAt:null,monitoringSchedulerSucceededAt:null,startedAt:'',stoppedAt:null,healthy:false}],overdueChecks:{count:3,oldestDueAt:null},reasons:['Monitoring scheduler stalled']});
    await settle(); fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Monitoring scheduler stalled'); expect(fixture.nativeElement.textContent).toContain('3 overdue observations');
    expect(fixture.nativeElement.querySelector('#worker-health').textContent).toContain('Stale');
  });
});
