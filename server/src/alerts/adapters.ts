import nodemailer from 'nodemailer';
import type { SmtpSettings } from '../config.ts';
import { alertText, type AlertPayload } from './payload.ts';

export const ALERT_ATTEMPT_TIMEOUT_MS = 15_000;

export async function deliver(kind: string, config: Record<string, unknown>, payload: AlertPayload, smtp: SmtpSettings | null, parentSignal?: AbortSignal): Promise<void> {
  const signal = AbortSignal.any([AbortSignal.timeout(ALERT_ATTEMPT_TIMEOUT_MS), ...(parentSignal ? [parentSignal] : [])]);
  signal.throwIfAborted();
  if (kind === 'email') return deliverEmail(config, payload, smtp, signal);
  if (kind === 'zulip') return deliverZulip(config, payload, signal);
  const url = stringField(config, 'url');
  if (!url) throw new Error('Alert destination URL is missing.');
  if (kind === 'slack') return postJson(url, { text: alertText(payload) }, signal);
  if (kind === 'discord') return postJson(url, { content: alertText(payload).slice(0, 2000) }, signal);
  if (kind === 'webhook') return postJson(url, payload, signal);
  throw new Error(`Unsupported alert destination kind ${kind}.`);
}

async function send(url: string, options: RequestInit, signal: AbortSignal): Promise<Response> {
  try { return await fetch(url, { ...options, signal }); }
  catch {
    // Fetch URL/connection errors can include credential-bearing destination URLs.
    throw new Error(signal.aborted ? 'Alert delivery was cancelled or timed out.' : 'Could not connect to the alert destination.');
  }
}

async function postJson(url: string, body: unknown, signal: AbortSignal): Promise<void> {
  const response = await send(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, signal);
  await response.body?.cancel();
  if (!response.ok) throw new Error(`Alert destination returned HTTP ${response.status}.`);
}

async function deliverZulip(config: Record<string, unknown>, payload: AlertPayload, signal: AbortSignal): Promise<void> {
  const siteUrl = stringField(config, 'siteUrl').replace(/\/$/, '');
  const botEmail = stringField(config, 'botEmail'), apiKey = stringField(config, 'apiKey');
  const stream = stringField(config, 'stream'), topic = stringField(config, 'topic') || 'Stakeout';
  if (!siteUrl || !botEmail || !apiKey || !stream) throw new Error('Zulip destination is incomplete.');
  const response = await send(`${siteUrl}/api/v1/messages`, {
    method: 'POST',
    headers: { Authorization: `Basic ${Buffer.from(`${botEmail}:${apiKey}`).toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ type: 'stream', to: stream, topic, content: alertText(payload) }),
  }, signal);
  await response.body?.cancel();
  if (!response.ok) throw new Error(`Zulip returned HTTP ${response.status}.`);
}

async function deliverEmail(config: Record<string, unknown>, payload: AlertPayload, smtp: SmtpSettings | null, signal: AbortSignal): Promise<void> {
  if (!smtp) throw new Error('SMTP is not configured.');
  const to = Array.isArray(config.to) ? config.to.filter((value): value is string => typeof value === 'string' && value.includes('@')) : [];
  if (!to.length) throw new Error('Email destination has no recipients.');
  const transport = nodemailer.createTransport({
    host: smtp.host, port: smtp.port, secure: smtp.secure,
    connectionTimeout: ALERT_ATTEMPT_TIMEOUT_MS, greetingTimeout: ALERT_ATTEMPT_TIMEOUT_MS,
    socketTimeout: ALERT_ATTEMPT_TIMEOUT_MS, dnsTimeout: ALERT_ATTEMPT_TIMEOUT_MS,
    ...(smtp.user ? { auth: { user: smtp.user, pass: smtp.password } } : {}),
  });
  try {
    // Nodemailer's signal closes the active connection, including TLS and SMTP I/O.
    await transport.sendMail({ from: smtp.from, to, subject: alertText(payload), text: `${alertText(payload)}\n\n${JSON.stringify(payload, null, 2)}`, signal });
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    throw error;
  } finally { transport.close(); }
}

function stringField(config: Record<string, unknown>, key: string): string {
  const value = config[key];
  return typeof value === 'string' ? value.trim() : '';
}
