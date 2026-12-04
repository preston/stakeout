import { TestBed } from '@angular/core/testing';
import { provideHttpClient, HttpErrorResponse } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { NgToastService } from 'ng-angular-popup';
import { DEFAULT_PREFERENCES, grantedPermissions, type SessionDto } from '@stakeout/core';
import { DashboardComponent } from './dashboard.component';
import { DashboardService } from '../../core/services/dashboard.service';
import { ServiceService } from '../../core/services/service.service';
import { HistoryService } from '../../core/services/history.service';
import { AuthService } from '../../core/services/auth.service';
import { Dashboard } from '../../core/models/dashboard.model';
import { MonitoredService } from '../../core/models/monitored-service.model';

const session: SessionDto = {user:{id:'user',username:'user',displayName:'User',email:null,isActive:true,hasPassword:true,ssoLinked:false,scimManaged:false,lastLoginAt:null,createdAt:'',updatedAt:''},authMethod:'local',csrfToken:'csrf',expiresAt:'',permissions:grantedPermissions(),privilegeCodes:[],preferences:{...DEFAULT_PREFERENCES}};
const settle = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };

describe('dashboard refresh and access boundaries', () => {
  const dashboard = Object.assign(new Dashboard(),{id:'d',name:'Private',isPublic:false});
  const image = {preview_url:'/v2/preview',original_url:'/v2/original',captured_at:null,last_attempt_at:null,last_error:null,stale:false};
  const service = Object.assign(new MonitoredService(),{id:'s',name:'Private service',screenshot:image,failure_screenshot:{...image,original_url:'/v2/failure',incident_id:'incident'}});
  let get: ReturnType<typeof vi.fn>;
  let index: ReturnType<typeof vi.fn>;
  let http: HttpTestingController;
  let auth: AuthService;
  beforeEach(() => {
    get = vi.fn(() => of(dashboard)); index = vi.fn(() => of([service]));
    TestBed.configureTestingModule({providers:[provideHttpClient(),provideHttpClientTesting(),provideRouter([]),
      {provide:ActivatedRoute,useValue:{paramMap:of(convertToParamMap({id:'d'})),queryParamMap:of(convertToParamMap({}))}},
      {provide:DashboardService,useValue:{get,formatErrorsTextFromResponse:()=> 'Request failed'}},
      {provide:ServiceService,useValue:{index,formatErrorsTextFromResponse:()=> 'Request failed'}},
      {provide:HistoryService,useValue:{screenshotDemand:()=>of({})}},
      {provide:NgToastService,useValue:{danger:vi.fn()}}]});
    TestBed.overrideComponent(DashboardComponent,{set:{template:''}});
    http = TestBed.inject(HttpTestingController); auth = TestBed.inject(AuthService); auth.acceptSession(session);
  });
  afterEach(() => { http.verify(); vi.restoreAllMocks(); });

  it('keeps failed refresh data visibly stale without advancing freshness or retrying every second', async () => {
    const now = Date.now(); const clock = vi.spyOn(Date,'now').mockReturnValue(now);
    const fixture = TestBed.createComponent(DashboardComponent); fixture.detectChanges(); await settle(); fixture.detectChanges(); await fixture.whenStable();
    const component = fixture.componentInstance; expect(component.loaded()).toBe(true);
    const acceptedAt = component.lastReload();
    index.mockReturnValue(throwError(()=>new HttpErrorResponse({status:503}))); clock.mockReturnValue(now + 1000);
    component.reload(); fixture.detectChanges(); await settle(); fixture.detectChanges(); await fixture.whenStable();
    expect(component.services()).toEqual([service]); expect(component.servicesStale()).toBe(true); expect(component.loadFailed()).toBe(true);
    expect(component.lastReload()).toBe(acceptedAt); expect(component.lastAttempt()).toBe(now + 1000);
    const calls = index.mock.calls.length; component.reloadIfNeeded(); fixture.detectChanges(); expect(index).toHaveBeenCalledTimes(calls);
    clock.mockReturnValue(now + 62000); component.reloadIfNeeded(); fixture.detectChanges(); await settle(); fixture.detectChanges();
    expect(index).toHaveBeenCalledTimes(calls + 1);
  });

  it('clears dashboard and selected image on access loss while retaining a valid account', async () => {
    const fixture = TestBed.createComponent(DashboardComponent); fixture.detectChanges(); await settle(); fixture.detectChanges(); await fixture.whenStable();
    const component = fixture.componentInstance; component.openScreenshot('s',true);
    expect(component.selectedService()?.screenshot?.original_url).toBe('/v2/failure');
    index.mockReturnValue(throwError(()=>new HttpErrorResponse({status:404})));
    component.reload(); fixture.detectChanges(); await settle(); fixture.detectChanges();
    expect(component.loaded()).toBe(false); expect(component.services()).toEqual([]); expect(component.selectedService()).toBeNull();
    expect(auth.isAuthenticated()).toBe(true);
    http.expectOne('/auth/session').flush(session); await settle(); expect(auth.isAuthenticated()).toBe(true);
  });

  it('invalidates cached dashboard content synchronously when the account generation changes', async () => {
    const fixture = TestBed.createComponent(DashboardComponent); fixture.detectChanges(); await settle(); fixture.detectChanges(); await fixture.whenStable();
    const component = fixture.componentInstance; expect(component.services()).toEqual([service]); component.openScreenshot('s');
    get.mockReturnValue(throwError(()=>new HttpErrorResponse({status:404}))); auth.clear();
    expect(component.loaded()).toBe(false); expect(component.services()).toEqual([]); expect(component.selectedService()).toBeNull();
    fixture.detectChanges(); await settle(); fixture.detectChanges(); expect(component.selectedServiceId()).toBeNull();
  });
});
