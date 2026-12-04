// Author: Preston Lee

import { Component, inject, signal, computed, effect, untracked } from '@angular/core';
import { RouterOutlet, RouterLink, RouterLinkActive, Router, NavigationEnd } from '@angular/router';
import { NgToastComponent } from 'ng-angular-popup';
import { toSignal } from '@angular/core/rxjs-interop';
import { filter, map } from 'rxjs';
import { STAKEOUT_PRIV_DASHBOARD_MANAGE, STAKEOUT_PRIV_PROFILE_MANAGE, STAKEOUT_PRIV_SYSTEM_MANAGE } from '@stakeout/core';
import { AuthService } from './core/services/auth.service';
import { SettingsService } from './core/services/settings.service';

@Component({
  selector: 'app-root',
  templateUrl: './app.component.html',
  styleUrl: './app.component.scss',
  standalone: true,
  imports: [RouterOutlet, RouterLink, RouterLinkActive, NgToastComponent],
  host: { '(document:keydown.escape)': 'onKioskEscape()' },
})
export class AppComponent {
  protected readonly settingsService = inject(SettingsService);
  protected readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  readonly accountMenu = signal(false);
  readonly helpMenu = signal(false);
  readonly navExpanded = signal(false);
  readonly feedbackUrl = 'https://github.com/preston/stakeout/issues';
  readonly documentationUrl = 'https://github.com/preston/stakeout/wiki';
  readonly logoutError = signal('');
  readonly title = (window as unknown as { STAKEOUT_UI_TITLE?: string }).STAKEOUT_UI_TITLE ?? 'Stakeout';
  readonly currentUrl = toSignal(this.router.events.pipe(filter(e => e instanceof NavigationEnd), map(e => e.urlAfterRedirects)), { initialValue: this.router.url });
  readonly dashboardRoute = computed(() => this.currentUrl() === '/' || this.currentUrl().startsWith('/dashboards/'));
  readonly kiosk = computed(() => new URL(this.currentUrl(), 'http://stakeout.local').searchParams.get('kiosk') === 'true');
  readonly canAdminister = computed(() => this.auth.can(STAKEOUT_PRIV_SYSTEM_MANAGE));
  readonly canEditDashboards = computed(() => this.auth.can(STAKEOUT_PRIV_DASHBOARD_MANAGE));
  readonly canManageProfile = computed(() => this.auth.can(STAKEOUT_PRIV_PROFILE_MANAGE));

  constructor() {
    effect(() => {
      const url = this.currentUrl();
      if ((/^\/system(\/|$)/.test(url) && !this.auth.can(STAKEOUT_PRIV_SYSTEM_MANAGE)) || (/^\/profile(\/|$)/.test(url) && !this.auth.can(STAKEOUT_PRIV_PROFILE_MANAGE))) {
        untracked(() => { void this.router.navigateByUrl('/'); });
      }
      if (!this.auth.can(STAKEOUT_PRIV_DASHBOARD_MANAGE) && this.settingsService.editable()) untracked(() => this.settingsService.setEditable(false));
    });
    effect(() => {
      if (this.kiosk()) untracked(() => this.settingsService.setEditable(false));
    });
  }

  onKioskEscape(): void {
    if (this.kiosk()) this.exitKiosk();
  }

  exitKiosk(): void {
    this.settingsService.setEditable(false);
    const url = this.router.parseUrl(this.router.url);
    delete url.queryParams['kiosk'];
    void this.router.navigateByUrl(url);
  }

  toggleHelp(): void {
    this.helpMenu.update(open => !open);
    if (this.helpMenu()) this.accountMenu.set(false);
  }

  toggleAccount(): void {
    this.accountMenu.update(open => !open);
    if (this.accountMenu()) this.helpMenu.set(false);
  }

  async logout(): Promise<void> {
    this.logoutError.set('');
    try { await this.auth.logout(); this.accountMenu.set(false); await this.router.navigateByUrl('/'); }
    catch { this.logoutError.set('Could not sign out. Please try again.'); }
  }
}
