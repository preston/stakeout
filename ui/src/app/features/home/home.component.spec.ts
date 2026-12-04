import { Component, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideRouter, Router } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { provideNgToast } from 'ng-angular-popup';
import { of } from 'rxjs';
import { vi } from 'vitest';
import { HomeComponent } from './home.component';
import { appConfig } from '../../app.config';
import { Dashboard } from '../../core/models/dashboard.model';
import { DashboardService } from '../../core/services/dashboard.service';
import { AuthService } from '../../core/services/auth.service';
import { SettingsService } from '../../core/services/settings.service';

@Component({ standalone: true, template: '' })
class DashboardStubComponent {}

describe('HomeComponent', () => {
  let component: HomeComponent;
  let fixture: ComponentFixture<HomeComponent>;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [HomeComponent],
      providers: [...appConfig.providers],
    });
    fixture = TestBed.createComponent(HomeComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('should default sidebar to active and sort by name ascending', () => {
    expect(component.sidebarActive()).toBe(true);
    expect(component.sort()).toBe('name');
    expect(component.order()).toBe('asc');
  });
  it('starts with a collapsed mobile sidebar and closes it after dashboard selection', () => {
    const previous = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true,
      value: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })) });
    try {
      const mobile = TestBed.createComponent(HomeComponent).componentInstance;
      expect(mobile.sidebarActive()).toBe(false);
      mobile.toggleSidebar(); expect(mobile.sidebarActive()).toBe(true);
      mobile.closeSidebarOnMobile(); expect(mobile.sidebarActive()).toBe(false);
    } finally {
      Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: previous });
    }
  });

});

describe('HomeComponent root redirect', () => {
  function setup(rows: Dashboard[], api: Partial<DashboardService> = {}) {
    const list = signal(rows);
    TestBed.configureTestingModule({
      imports: [HomeComponent, DashboardStubComponent],
      providers: [
        provideHttpClient(),
        provideNgToast(),
        provideRouter([
          { path: '', component: HomeComponent, children: [{ path: 'dashboards/:id', component: DashboardStubComponent }] },
        ]),
        {
          provide: DashboardService,
          useValue: {
            index: () => of(list()),
            delete: (dashboard: Dashboard) => { list.set(list().filter((row) => row.id !== dashboard.id)); return of(dashboard); },
            formatErrorsTextFromResponse: () => '',
            ...api,
          },
        },
        { provide: AuthService, useValue: { accountVersion: signal(0), can: () => false } },
        { provide: SettingsService, useValue: { settings: signal({ dashboardOrder: 'asc' }), editable: signal(false), setEditable: vi.fn(), change: vi.fn() } },
      ],
    });
    return list;
  }

  it('sends logo / Dashboards navigation back to `/` to the first dashboard', async () => {
    setup([
      Object.assign(new Dashboard(), { id: 'd1', name: 'Alpha' }),
      Object.assign(new Dashboard(), { id: 'd2', name: 'Beta' }),
    ]);

    const harness = await RouterTestingHarness.create('/');
    const router = TestBed.inject(Router);
    await harness.fixture.whenStable();
    expect(router.url).toBe('/dashboards/d1');

    await harness.navigateByUrl('/dashboards/d2');
    expect(router.url).toBe('/dashboards/d2');

    await harness.navigateByUrl('/');
    await harness.fixture.whenStable();
    expect(router.url).toBe('/dashboards/d1');
  });

  it('opens the next dashboard after deleting the current one', async () => {
    setup([
      Object.assign(new Dashboard(), { id: 'd1', name: 'Alpha' }),
      Object.assign(new Dashboard(), { id: 'd2', name: 'Beta' }),
    ]);

    const harness = await RouterTestingHarness.create('/');
    const router = TestBed.inject(Router);
    await harness.fixture.whenStable();
    expect(router.url).toBe('/dashboards/d1');

    const home = harness.routeDebugElement!.componentInstance as HomeComponent;
    home.delete(Object.assign(new Dashboard(), { id: 'd1', name: 'Alpha' }));
    await harness.fixture.whenStable();
    expect(router.url).toBe('/dashboards/d2');
  });
});
