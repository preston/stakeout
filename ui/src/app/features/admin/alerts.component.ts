import { DatePipe } from '@angular/common';
import type { AlertDestinationDto as Destination, AlertKind as Kind, AlertDeliveryListResponse } from '@stakeout/core';
import { Component, OnInit, computed, inject, signal, DestroyRef } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { form, FormField, FormRoot, hidden, pattern, required, validate } from '@angular/forms/signals';
import { firstValueFrom } from 'rxjs';
import { API_URL } from '../../core/services/auth.service';
import { apiErrorMessage } from '../../core/utils/api-error.util';

interface Capabilities { smtp: boolean }

const URL_KINDS = new Set<Kind>(['webhook', 'slack', 'discord']);
const KIND_LABELS: Record<Kind, string> = {
  webhook: 'Webhook',
  slack: 'Slack',
  discord: 'Discord',
  zulip: 'Zulip',
  email: 'Email',
};
const empty = () => ({ name: '', kind: 'webhook' as Kind, enabled: true, url: '', siteUrl: '', botEmail: '', apiKey: '', stream: '', topic: '', to: '' });
const httpUrl = /^https?:\/\/.+/i;

@Component({ selector: 'app-alerts', imports: [FormField, FormRoot, DatePipe], templateUrl: './alerts.component.html' })
export class AlertsComponent implements OnInit {
  private readonly http = inject(HttpClient);
  private readonly destroyRef = inject(DestroyRef);
  readonly kinds = (Object.keys(KIND_LABELS) as Kind[]).map(kind => ({ value: kind, label: KIND_LABELS[kind] }));
  readonly destinations = signal<Destination[]>([]);
  readonly smtpConfigured = signal(false);
  readonly selectedId = signal<string | null>(null);
  readonly creating = signal(false);
  readonly loading = signal(true);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly message = signal('');
  readonly draft = signal(empty());
  readonly alertForm = form(this.draft, path => {
    required(path.name, { message: 'Name is required' });
    validate(path.name, ({ value }) => {
      const name = value().trim();
      if (!name) return null;
      const taken = this.destinations().some(item => item.name === name && item.id !== this.selectedId());
      return taken ? { kind: 'unique', message: 'Name has already been taken' } : null;
    });
    required(path.kind, { message: 'Kind is required' });

    hidden(path.url, ({ valueOf }) => !URL_KINDS.has(valueOf(path.kind)));
    required(path.url, { message: 'URL is required', when: () => !this.keepsSecret('url') });
    pattern(path.url, httpUrl, { message: 'URL must be an HTTP(S) URL' });

    hidden(path.siteUrl, ({ valueOf }) => valueOf(path.kind) !== 'zulip');
    required(path.siteUrl, { message: 'Site URL is required' });
    pattern(path.siteUrl, httpUrl, { message: 'Site URL must be an HTTP(S) URL' });
    hidden(path.botEmail, ({ valueOf }) => valueOf(path.kind) !== 'zulip');
    required(path.botEmail, { message: 'Bot email is required' });
    validate(path.botEmail, ({ value }) => {
      const email = value().trim();
      if (!email) return null;
      return email.includes('@') ? null : { kind: 'email', message: 'Bot email must be an email address' };
    });
    hidden(path.apiKey, ({ valueOf }) => valueOf(path.kind) !== 'zulip');
    required(path.apiKey, { message: 'API key is required', when: () => !this.keepsSecret('apiKey') });
    hidden(path.stream, ({ valueOf }) => valueOf(path.kind) !== 'zulip');
    required(path.stream, { message: 'Stream is required' });
    hidden(path.topic, ({ valueOf }) => valueOf(path.kind) !== 'zulip');

    hidden(path.to, ({ valueOf }) => valueOf(path.kind) !== 'email');
    required(path.to, { message: 'At least one recipient is required' });
    validate(path.to, ({ value }) => {
      const raw = value().trim();
      if (!raw) return null;
      const recipients = raw.split(',').map(item => item.trim()).filter(Boolean);
      if (recipients.some(item => !item.includes('@') || item.includes(' '))) {
        return { kind: 'email', message: 'Enter comma-separated email addresses' };
      }
      return null;
    });
  }, {
    submission: {
      action: async (field) => {
        this.busy.set(true); this.error.set(''); this.message.set('');
        try {
          const draft = this.draft();
          const created = this.creating();
          const body = { name: draft.name.trim(), kind: draft.kind, enabled: draft.enabled, config: this.config(draft) };
          const saved = await firstValueFrom((created
            ? this.http.post<Destination>(`${API_URL}/admin/alert-destinations`, body)
            : this.http.patch<Destination>(`${API_URL}/admin/alert-destinations/${this.selectedId()}`, body)).pipe(takeUntilDestroyed(this.destroyRef)));
          await this.load();
          if (this.error()) return { kind: 'server', message: this.error() };
          this.creating.set(false); this.selectedId.set(saved.id); this.draft.set(this.from(saved));
          this.message.set(created ? 'Destination created.' : 'Destination updated.');
          return undefined;
        } catch (error) {
          const body = error instanceof HttpErrorResponse ? error.error : (error as { error?: unknown })?.error;
          const name = body && typeof body === 'object' && !Array.isArray(body) ? (body as { name?: unknown }).name : undefined;
          if (Array.isArray(name) && typeof name[0] === 'string') {
            return { kind: 'server', message: name[0], fieldTree: field.name };
          }
          this.error.set(apiErrorMessage(error));
          return { kind: 'server', message: apiErrorMessage(error) };
        } finally { this.busy.set(false); }
      },
    },
  });
  readonly selected = computed(() => this.destinations().find(item => item.id === this.selectedId()) ?? null);
  readonly kindNeedsServerConfig = computed(() => this.draft().kind === 'email' && !this.smtpConfigured());
  readonly canTest = computed(() => !!this.selectedId() && !this.kindNeedsServerConfig());
  readonly kindLabel = (kind: Kind) => KIND_LABELS[kind] ?? kind;

  readonly deliveryPage = signal(1);
  readonly deliveries = signal<AlertDeliveryListResponse | null>(null);
  readonly deliveriesLoading = signal(false);
  readonly deliveriesError = signal('');
  ngOnInit(): void { void this.load(); void this.loadDeliveries(); }
  keepsSecret(field: 'url' | 'apiKey'): boolean {
    const selected = this.selected();
    return !this.creating() && selected?.kind === this.draft().kind && selected?.secrets[field] === true;
  }
  async loadDeliveries(page = this.deliveryPage()): Promise<void> {
    this.deliveriesLoading.set(true); this.deliveriesError.set('');
    try {
      const result = await firstValueFrom(this.http.get<AlertDeliveryListResponse>(`${API_URL}/admin/alert-deliveries`, {params: {page, limit: 100}}).pipe(takeUntilDestroyed(this.destroyRef)));
      this.deliveries.set(result); this.deliveryPage.set(page);
    } catch (error) { if (!this.destroyRef.destroyed) this.deliveriesError.set(apiErrorMessage(error)); }
    finally { if (!this.destroyRef.destroyed) this.deliveriesLoading.set(false); }
  }
  async load(): Promise<void> {
    this.loading.set(true);
    try {
      const [destinations, capabilities] = await Promise.all([
        firstValueFrom(this.http.get<Destination[]>(`${API_URL}/admin/alert-destinations`).pipe(takeUntilDestroyed(this.destroyRef))),
        firstValueFrom(this.http.get<Capabilities>(`${API_URL}/admin/alert-destinations/capabilities`).pipe(takeUntilDestroyed(this.destroyRef))),
      ]);
      this.destinations.set(destinations);
      this.smtpConfigured.set(!!capabilities.smtp);
    } catch (error) { this.error.set(apiErrorMessage(error)); }
    finally { if (!this.destroyRef.destroyed) this.loading.set(false); }
  }
  select(destination: Destination): void {
    this.creating.set(false); this.selectedId.set(destination.id); this.error.set(''); this.message.set('');
    this.draft.set(this.from(destination));
  }
  create(): void { this.selectedId.set(null); this.creating.set(true); this.draft.set(empty()); this.error.set(''); this.message.set(''); }
  async duplicate(): Promise<void> {
    const destination = this.selected();
    if (!destination || this.busy()) return;
    this.busy.set(true); this.error.set(''); this.message.set('');
    try {
      const saved = await firstValueFrom(this.http.post<Destination>(`${API_URL}/admin/alert-destinations/${destination.id}/duplicate`, {name: this.copyName(destination.name)}).pipe(takeUntilDestroyed(this.destroyRef)));
      await this.load(); this.select(saved); this.message.set('Destination duplicated.');
    } catch (error) { if (!this.destroyRef.destroyed) this.error.set(apiErrorMessage(error)); }
    finally { if (!this.destroyRef.destroyed) this.busy.set(false); }
  }
  fieldInvalid(field: { touched(): boolean; invalid(): boolean }): boolean {
    return field.touched() && field.invalid();
  }
  fieldErrors(field: { errors(): readonly { message?: string }[] }): string {
    return field.errors().map(error => error.message).filter(Boolean).join(' ');
  }
  async test(): Promise<void> {
    if (!this.canTest()) return;
    this.busy.set(true); this.error.set(''); this.message.set('');
    try {
      await firstValueFrom(this.http.post(`${API_URL}/admin/alert-destinations/${this.selectedId()}/test`, {}).pipe(takeUntilDestroyed(this.destroyRef)));
      this.message.set('Test sent.');
    } catch (error) { this.error.set(apiErrorMessage(error)); }
    finally { this.busy.set(false); }
  }
  async remove(): Promise<void> {
    if (!this.selectedId()) return;
    this.busy.set(true); this.error.set('');
    try {
      await firstValueFrom(this.http.delete(`${API_URL}/admin/alert-destinations/${this.selectedId()}`).pipe(takeUntilDestroyed(this.destroyRef)));
      this.selectedId.set(null); this.creating.set(false); this.draft.set(empty());
      await this.load();
      this.message.set('Destination removed.');
    } catch (error) { this.error.set(apiErrorMessage(error)); }
    finally { this.busy.set(false); }
  }
  private copyName(name: string): string {
    const taken = new Set(this.destinations().map(item => item.name));
    const base = `${name} (copy)`;
    if (!taken.has(base)) return base;
    for (let index = 2; ; index += 1) {
      const candidate = `${name} (copy ${index})`;
      if (!taken.has(candidate)) return candidate;
    }
  }
  private from(destination: Destination) {
    const config = destination.config ?? {};
    return { ...empty(), name: destination.name, kind: destination.kind, enabled: destination.enabled,
      url: '', siteUrl: String(config['siteUrl'] ?? ''), botEmail: String(config['botEmail'] ?? ''),
      apiKey: '', stream: String(config['stream'] ?? ''), topic: String(config['topic'] ?? ''),
      to: Array.isArray(config['to']) ? config['to'].join(', ') : '' };
  }
  private config(draft: ReturnType<typeof empty>) {
    if (draft.kind === 'zulip') return { siteUrl: draft.siteUrl, botEmail: draft.botEmail, apiKey: draft.apiKey, stream: draft.stream, topic: draft.topic };
    if (draft.kind === 'email') return { to: draft.to.split(',').map(item => item.trim()).filter(Boolean) };
    return { url: draft.url };
  }
}
