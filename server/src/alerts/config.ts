import { ApiError } from '../api/errors.ts';
import type { AlertKind } from '@stakeout/core';
export type { AlertKind } from '@stakeout/core';

export const ALERT_KINDS = ['webhook', 'slack', 'discord', 'zulip', 'email'] as const;


const URL_KINDS = new Set<AlertKind>(['webhook', 'slack', 'discord']);

export function destinationConfig(kind: string, input: unknown, existing?: Record<string, unknown>): Record<string, unknown> {
  if (!ALERT_KINDS.includes(kind as AlertKind)) throw new ApiError(422, { kind: ['is not supported'] });
  const patch = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const current = existing ?? {};
  if (URL_KINDS.has(kind as AlertKind)) {
    const url = keptSecret(patch.url, current.url);
    httpUrl(url, 'url');
    return { url };
  }
  if (kind === 'zulip') {
    const siteUrl = keptSecret(patch.siteUrl, current.siteUrl);
    const botEmail = typeof patch.botEmail === 'string' && patch.botEmail.trim() ? patch.botEmail.trim() : stringOr(current.botEmail);
    const apiKey = keptSecret(patch.apiKey, current.apiKey);
    const stream = typeof patch.stream === 'string' && patch.stream.trim() ? patch.stream.trim() : stringOr(current.stream);
    const topic = typeof patch.topic === 'string' ? patch.topic.trim() : stringOr(current.topic);
    httpUrl(siteUrl, 'siteUrl');
    if (!botEmail?.includes('@')) throw new ApiError(422, { botEmail: ['must be an email address'] });
    if (!apiKey) throw new ApiError(422, { apiKey: ["can't be blank"] });
    if (!stream) throw new ApiError(422, { stream: ["can't be blank"] });
    return { siteUrl: siteUrl.replace(/\/$/, ''), botEmail, apiKey, stream, ...(topic ? { topic } : {}) };
  }
  const to = recipients(patch.to ?? current.to);
  if (!to.length) throw new ApiError(422, { to: ['must include an email address'] });
  return { to };
}

function keptSecret(next: unknown, previous: unknown): string {
  if (typeof next === 'string' && next.trim()) return next.trim();
  return stringOr(previous);
}

function stringOr(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function recipients(value: unknown): string[] {
  const source = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  return [...new Set(source.map(item => String(item).trim()).filter(item => item.includes('@') && !item.includes(' ')))];
}

function httpUrl(value: string, field: string): void {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) throw new Error('invalid');
  } catch { throw new ApiError(422, { [field]: ['must be a valid HTTP(S) URL without embedded username or password'] }); }
}
