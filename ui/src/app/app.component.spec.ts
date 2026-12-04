// Author: Preston Lee

import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { AppComponent } from './app.component';
import { appConfig } from './app.config';

describe('AppComponent', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [AppComponent],
      providers: [...appConfig.providers],
    }).compileComponents();
  });

  it('should create the app', () => {
    const fixture = TestBed.createComponent(AppComponent);
    expect(fixture.componentInstance).toBeTruthy();
  });

  it('should render router outlet', () => {
    const fixture = TestBed.createComponent(AppComponent);
    fixture.detectChanges();
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('router-outlet')).toBeTruthy();
  });

  it('shows Help links without signing in', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const component = fixture.componentInstance;
    fixture.detectChanges();
    const compiled = fixture.nativeElement as HTMLElement;
    const help = compiled.querySelector('#nav-help') as HTMLButtonElement;
    const signIn = compiled.querySelector('#nav-sign-in') as HTMLAnchorElement;
    expect(signIn).toBeTruthy();
    expect(help.compareDocumentPosition(signIn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    help.click();
    fixture.detectChanges();
    const feedback = compiled.querySelector('#nav-help-feedback') as HTMLAnchorElement;
    const docs = compiled.querySelector('#nav-help-documentation') as HTMLAnchorElement;
    expect(feedback.textContent).toContain('Feedback');
    expect(feedback.href).toBe(component.feedbackUrl);
    expect(feedback.target).toBe('_blank');
    expect(feedback.rel).toContain('noopener');
    expect(docs.textContent).toContain('Documentation');
    expect(docs.href).toBe(component.documentationUrl);
    expect(docs.target).toBe('_blank');
  });

  it('closes the account menu when Help opens', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const component = fixture.componentInstance;
    component.accountMenu.set(true);
    component.toggleHelp();
    expect(component.helpMenu()).toBe(true);
    expect(component.accountMenu()).toBe(false);
    component.toggleAccount();
    expect(component.accountMenu()).toBe(true);
    expect(component.helpMenu()).toBe(false);
  });

  it('exits kiosk mode on Escape', async () => {
    const fixture = TestBed.createComponent(AppComponent);
    const component = fixture.componentInstance;
    const router = TestBed.inject(Router);
    await router.navigateByUrl('/dashboards/d1?kiosk=true');
    fixture.detectChanges();
    expect(component.kiosk()).toBe(true);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await fixture.whenStable();
    expect(router.url).not.toContain('kiosk=true');
  });
});
