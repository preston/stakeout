export interface Config {
  databaseUrl: string;
  port: number;
  bootstrapUsername: string;
  bootstrapPassword: string;
  production: boolean;
  corsOrigin: string;
  trustProxy: boolean | number | string;
  chromeUrl: string;
  chromeToken: string;
  workerConcurrency: number;
  screenshotWorkerConcurrency: number;
  serverJobWorkerConcurrency: number;
  serverJobLeaseMs: number;
  jobLeaseMs: number;
  jobPollIntervalMs: number;
  historyPruneIntervalMs: number;
  historyPruneBatchSize: number;
  publicUrl: string;
  smtp: SmtpSettings | null;
  sso: SsoSettings | null;
  scimBearerTokens: string[];
  bootstrapAdministratorEmails: string[];
}

export interface SsoSettings {
  scimIdClaim: string;
  issuerUrl: string;
  clientId: string;
  clientSecret: string;
  clientSecretPrevious: string[];
  redirectUrl: string;
  scopes: string;
  postLogoutRedirectUrl: string;
  uiBaseUrl: string;
  sessionSecret: string;
  sessionSecretPrevious: string[];
}

export interface SmtpSettings {
  host: string;
  port: number;
  user: string;
  password: string;
  from: string;
  secure: boolean;
}

function positiveInteger(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${name} must be a positive integer`);
  return parsed;
}

function proxyTrust(value: string | undefined): boolean | number | string {
  const input = value?.trim();
  if (!input || input === 'false') return false;
  if (input === 'true') return true;
  if (/^\d+$/.test(input)) {
    const hops = Number(input);
    if (!Number.isSafeInteger(hops)) throw new Error('STAKEOUT_SERVER_TRUST_PROXY contains an invalid hop count');
    return hops;
  }
  return input;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.STAKEOUT_SERVER_DATABASE_URL ?? env.DATABASE_URL ?? '';
  if (!databaseUrl) throw new Error('STAKEOUT_SERVER_DATABASE_URL is required');
  const parsed = new URL(databaseUrl);
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) throw new Error('Database URL must use PostgreSQL');
  if ((parsed.searchParams.get('schema') ?? 'public') !== 'public') {
    throw new Error('Stakeout currently requires the public PostgreSQL schema');
  }
  const port = positiveInteger(env.PORT ?? env.STAKEOUT_SERVER_PORT, 3000, 'PORT');
  if (port > 65535) throw new Error('PORT must be at most 65535');
  const jobLeaseMs = positiveInteger(env.STAKEOUT_SERVER_WORKER_LEASE_MS, 90_000, 'STAKEOUT_SERVER_WORKER_LEASE_MS');
  if (jobLeaseMs <= 60_000) throw new Error('STAKEOUT_SERVER_WORKER_LEASE_MS must exceed the 60 second check timeout');
  const origins = (env.STAKEOUT_SERVER_CORS_ORIGIN ?? 'http://localhost:4200').split(',').map(s => s.trim());
  for (const origin of origins) {
    if (!origin || !['http:', 'https:'].includes(new URL(origin).protocol) || new URL(origin).origin !== origin) throw new Error('STAKEOUT_SERVER_CORS_ORIGIN must contain explicit HTTP(S) origins.');
  }
  if (Boolean(env.STAKEOUT_SERVER_BOOTSTRAP_USERNAME) !== Boolean(env.STAKEOUT_SERVER_BOOTSTRAP_PASSWORD)) throw new Error('Set STAKEOUT_SERVER_BOOTSTRAP_USERNAME and STAKEOUT_SERVER_BOOTSTRAP_PASSWORD together.');
  const publicUrl = (env.STAKEOUT_SERVER_PUBLIC_URL ?? '').trim().replace(/\/$/, '');
  if (publicUrl) {
    const parsed = new URL(publicUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('STAKEOUT_SERVER_PUBLIC_URL must be an HTTP(S) URL');
  }
  const corsOrigin = env.STAKEOUT_SERVER_CORS_ORIGIN ?? 'http://localhost:4200';
  return {
    databaseUrl, port,
    bootstrapUsername: env.STAKEOUT_SERVER_BOOTSTRAP_USERNAME ?? '',
    bootstrapPassword: env.STAKEOUT_SERVER_BOOTSTRAP_PASSWORD ?? '',
    production: env.NODE_ENV === 'production',
    corsOrigin,
    trustProxy: proxyTrust(env.STAKEOUT_SERVER_TRUST_PROXY),
    chromeUrl: env.STAKEOUT_SERVER_CHROME_URL ?? '',
    chromeToken: env.STAKEOUT_SERVER_CHROME_TOKEN ?? '',
    workerConcurrency: positiveInteger(env.STAKEOUT_SERVER_WORKER_CONCURRENCY, 3, 'STAKEOUT_SERVER_WORKER_CONCURRENCY'),
    screenshotWorkerConcurrency: positiveInteger(env.STAKEOUT_SERVER_SCREENSHOT_WORKER_CONCURRENCY, 1, 'STAKEOUT_SERVER_SCREENSHOT_WORKER_CONCURRENCY'),
    serverJobWorkerConcurrency: positiveInteger(env.STAKEOUT_SERVER_JOB_WORKER_CONCURRENCY, 1, 'STAKEOUT_SERVER_JOB_WORKER_CONCURRENCY'),
    serverJobLeaseMs: positiveInteger(env.STAKEOUT_SERVER_JOB_LEASE_MS, 300_000, 'STAKEOUT_SERVER_JOB_LEASE_MS'),
    jobLeaseMs,
    jobPollIntervalMs: positiveInteger(env.STAKEOUT_SERVER_WORKER_POLL_INTERVAL_MS, 1000, 'STAKEOUT_SERVER_WORKER_POLL_INTERVAL_MS'),
    historyPruneIntervalMs: positiveInteger(env.STAKEOUT_SERVER_HISTORY_PRUNE_INTERVAL_MS, 60_000, 'STAKEOUT_SERVER_HISTORY_PRUNE_INTERVAL_MS'),
    historyPruneBatchSize: positiveInteger(env.STAKEOUT_SERVER_HISTORY_PRUNE_BATCH_SIZE, 1000, 'STAKEOUT_SERVER_HISTORY_PRUNE_BATCH_SIZE'),
    publicUrl, smtp: smtpSettings(env),
    sso: ssoSettings(env, corsOrigin),
    scimBearerTokens: scimTokens(env),
    bootstrapAdministratorEmails: list(env.STAKEOUT_SERVER_BOOTSTRAP_ADMINISTRATOR_EMAILS).map(email => email.toLowerCase()),
  };
}

function list(value: string | undefined): string[] {
  return (value ?? '').split(',').map(item => item.trim()).filter(Boolean);
}

function assertHttp(value: string, name: string): void {
  let parsed: URL;
  try { parsed = new URL(value); }
  catch { throw new Error(`${name} must be an HTTP(S) URL`); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(`${name} must be an HTTP(S) URL`);
}

function ssoSettings(env: NodeJS.ProcessEnv, corsOrigin: string): SsoSettings | null {
  const issuerUrl = env.STAKEOUT_SERVER_SSO_ISSUER_URL?.trim() ?? '';
  const clientId = env.STAKEOUT_SERVER_SSO_CLIENT_ID?.trim() ?? '';
  const clientSecret = env.STAKEOUT_SERVER_SSO_CLIENT_SECRET ?? '';
  const redirectUrl = env.STAKEOUT_SERVER_SSO_REDIRECT_URL?.trim() ?? '';
  const sessionSecret = env.STAKEOUT_SERVER_SESSION_SECRET ?? '';
  const pieces = [issuerUrl, clientId, clientSecret, redirectUrl, sessionSecret];
  if (pieces.every(piece => piece === '')) return null;
  if (pieces.some(piece => piece === '')) {
    throw new Error('Set STAKEOUT_SERVER_SSO_ISSUER_URL, STAKEOUT_SERVER_SSO_CLIENT_ID, STAKEOUT_SERVER_SSO_CLIENT_SECRET, STAKEOUT_SERVER_SSO_REDIRECT_URL, and STAKEOUT_SERVER_SESSION_SECRET together.');
  }
  if (sessionSecret.length < 16) throw new Error('STAKEOUT_SERVER_SESSION_SECRET must be at least 16 characters.');
  const uiBase = (env.STAKEOUT_SERVER_UI_BASE_URL?.trim() || corsOrigin.split(',')[0]?.trim() || 'http://localhost:4200').replace(/\/$/, '');
  const postLogout = env.STAKEOUT_SERVER_SSO_POST_LOGOUT_REDIRECT_URL?.trim() || `${uiBase}/`;
  assertHttp(uiBase, 'STAKEOUT_SERVER_UI_BASE_URL');
  assertHttp(postLogout, 'STAKEOUT_SERVER_SSO_POST_LOGOUT_REDIRECT_URL');
  assertHttp(redirectUrl, 'STAKEOUT_SERVER_SSO_REDIRECT_URL');
  assertHttp(issuerUrl, 'STAKEOUT_SERVER_SSO_ISSUER_URL');
  return {
    issuerUrl,
    scimIdClaim: env.STAKEOUT_SERVER_SSO_SCIM_ID_CLAIM?.trim() || 'oid',
    clientId, clientSecret,
    clientSecretPrevious: list(env.STAKEOUT_SERVER_SSO_CLIENT_SECRET_PREVIOUS).filter(secret => secret !== clientSecret),
    redirectUrl,
    scopes: env.STAKEOUT_SERVER_SSO_SCOPES?.trim() || 'openid profile email offline_access',
    postLogoutRedirectUrl: postLogout,
    uiBaseUrl: uiBase,
    sessionSecret,
    sessionSecretPrevious: list(env.STAKEOUT_SERVER_SESSION_SECRET_PREVIOUS).filter(secret => secret !== sessionSecret && secret.length >= 16),
  };
}

function scimTokens(env: NodeJS.ProcessEnv): string[] {
  const current = env.STAKEOUT_SERVER_SCIM_BEARER_TOKEN?.trim() ?? '';
  const previous = env.STAKEOUT_SERVER_SCIM_BEARER_TOKEN_PREVIOUS?.trim() ?? '';
  if (!current && !previous) return [];
  if (!current) throw new Error('STAKEOUT_SERVER_SCIM_BEARER_TOKEN is required when STAKEOUT_SERVER_SCIM_BEARER_TOKEN_PREVIOUS is set.');
  for (const token of [current, previous].filter(Boolean)) {
    if (token.length < 32 || /\s/.test(token)) throw new Error('SCIM bearer tokens must be at least 32 characters with no whitespace.');
  }
  return previous && previous !== current ? [current, previous] : [current];
}

function smtpSettings(env: NodeJS.ProcessEnv): SmtpSettings | null {
  const host = env.STAKEOUT_SERVER_SMTP_HOST?.trim() ?? '';
  const from = env.STAKEOUT_SERVER_SMTP_FROM?.trim() ?? '';
  if (!host && !from && !env.STAKEOUT_SERVER_SMTP_PORT && !env.STAKEOUT_SERVER_SMTP_USERNAME && !env.STAKEOUT_SERVER_SMTP_PASSWORD) return null;
  if (!host || !from) throw new Error('Set STAKEOUT_SERVER_SMTP_HOST and STAKEOUT_SERVER_SMTP_FROM together.');
  const port = positiveInteger(env.STAKEOUT_SERVER_SMTP_PORT, 587, 'STAKEOUT_SERVER_SMTP_PORT');
  if (port > 65535) throw new Error('STAKEOUT_SERVER_SMTP_PORT must be at most 65535');
  return { host, port, from, user: env.STAKEOUT_SERVER_SMTP_USERNAME?.trim() ?? '', password: env.STAKEOUT_SERVER_SMTP_PASSWORD ?? '', secure: port === 465 };
}
