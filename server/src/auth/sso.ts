// Author: Preston Lee

import { Router, type Response } from 'express';
import * as oidc from 'openid-client';
import { Prisma, type PrismaClient } from '@prisma/client';
import { ApiError } from '../api/errors.ts';
import { assignRole } from '../authorization/assign.ts';
import type { SsoSettings } from '../config.ts';
import { SESSION_COOKIE, SESSION_MS, createSession, tokenHash, usersTransaction, verifyPassword } from './accounts.ts';
import type { AccountSession, AuthenticationConfig } from './routes.ts';
import { cookieOptions } from './cookies.ts';
import { decryptSecret, encryptSecret, hmacSign, hmacVerify } from './crypto.ts';
import { uniqueUsername, usernameFromIdentity, usernameFromLabel } from './identity.ts';

const STATE_COOKIE = 'stakeout_oidc_state';
const configurations = new Map<string, oidc.Configuration>();

interface LoginState { codeVerifier: string; state: string; nonce: string; returnTo: string; expiresAt: number; linkAttemptId?: string; }
const LOGIN_STATE_MS = 10 * 60 * 1000;

export function ssoRouter(prisma: PrismaClient, config: AuthenticationConfig & { sso: SsoSettings | null; bootstrapAdministratorEmails?: string[] }) {
  const router = Router();
  router.use('/sso', (_request, response, next) => { response.set('Cache-Control', 'no-store'); next(); });
  router.get('/sso/login', async (request, response) => {
    const sso = requiredSso(config.sso);
    let discovered: oidc.Configuration;
    try { discovered = await oidcConfiguration(sso); }
    catch { response.redirect(loginError(sso, 'unavailable')); return; }
    response.redirect(await beginAuthorization(prisma, response, config, sso, discovered,
      safePath(typeof request.query.returnTo === 'string' ? request.query.returnTo : '/')));
  });
  router.get('/sso/callback', async (request, response) => {
    const sso = requiredSso(config.sso);
    let linking = false;
    const fail = (reason: string) => { response.clearCookie(STATE_COOKIE, cookieOptions(config)); response.redirect(linking ? `${sso.uiBaseUrl}/profile?ssoError=${encodeURIComponent(reason)}` : loginError(sso, reason)); };
    const raw = request.cookies?.[STATE_COOKIE];
    const verified = typeof raw === 'string' ? hmacVerify(raw, [sso.sessionSecret, ...sso.sessionSecretPrevious]) : null;
    if (!verified) { fail('invalid_login_state'); return; }
    let loginState: LoginState;
    try { loginState = JSON.parse(Buffer.from(verified, 'base64url').toString('utf8')) as LoginState; }
    catch { fail('invalid_login_state'); return; }
    linking = !!loginState?.linkAttemptId;
    if (!validLoginState(loginState)) { fail('invalid_login_state'); return; }
    const callback = new URL(sso.redirectUrl);
    callback.search = new URL(request.originalUrl, `${request.protocol}://${request.get('host')}`).search;
    let tokens: oidc.TokenEndpointResponse & oidc.TokenEndpointResponseHelpers;
    try {
      tokens = await authorizationCode(sso, callback, loginState);
    } catch { fail('token_exchange_failed'); return; }
    const claims = tokens.claims();
    if (!claims?.sub) { fail('missing_sub'); return; }
    const idToken = typeof tokens.id_token === 'string' ? encryptSecret(sso.sessionSecret, tokens.id_token) : null;
    const issue = async (tx: Prisma.TransactionClient, userId: string) => {
      const current = await tx.user.findUnique({ where: { id: userId } });
      if (!current?.isActive || current.scimDeletedAt) return null;
      await tx.session.deleteMany({ where: { OR: [{ expiresAt: { lte: new Date() } }, ...(request.stakeoutSession ? [{ id: request.stakeoutSession.id }] : [])] } });
      return createSession(tx, userId, { authMethod: 'sso', idToken });
    };
    let issued: Awaited<ReturnType<typeof issue>>;
    try {
      if (loginState.linkAttemptId) {
        issued = await usersTransaction(prisma, async tx => {
          const user = await consumeSsoLinkTransaction(tx, sso, loginState, claims as Record<string, unknown>, request.stakeoutSession);
          return issue(tx, user.id);
        });
      } else {
        const user = await upsertUserFromClaims(prisma, sso.issuerUrl, claims as Record<string, unknown>, config.bootstrapAdministratorEmails ?? [], sso.scimIdClaim);
        issued = await usersTransaction(prisma, tx => issue(tx, user.id));
      }
    } catch (error) {
      if (error instanceof InactiveIdentityError) { fail('account_disabled'); return; }
      if (error instanceof IdentityConflictError) { fail('identity_conflict'); return; }
      throw error;
    }
    if (!issued) { fail('account_disabled'); return; }
    response.clearCookie(STATE_COOKIE, cookieOptions(config));
    response.cookie(SESSION_COOKIE, issued.token, { ...cookieOptions(config), maxAge: SESSION_MS });
    response.redirect(uiUrl(sso, linking ? '/profile?ssoLinked=true' : loginState.returnTo));
  });
  router.get('/sso/logout', async (request, response) => {
    const sso = config.sso;
    let hint: string | undefined;
    if (request.stakeoutSession) {
      if (sso && request.stakeoutSession.idToken) hint = decryptIdToken(sso, request.stakeoutSession.idToken);
      await prisma.session.deleteMany({ where: { id: request.stakeoutSession.id } });
    }
    response.clearCookie(SESSION_COOKIE, cookieOptions(config));
    if (!sso) { response.redirect(config.corsOrigin.split(',')[0]?.trim() || '/'); return; }
    try {
      const discovered = await oidcConfiguration(sso);
      if (discovered.serverMetadata().end_session_endpoint) {
        response.redirect(oidc.buildEndSessionUrl(discovered, { post_logout_redirect_uri: sso.postLogoutRedirectUrl, ...(hint ? { id_token_hint: hint } : {}) }).href);
        return;
      }
    } catch { /* Fall back to the application. */ }
    response.redirect(sso.postLogoutRedirectUrl);
  });
  return router;
}

function requiredSso(sso: SsoSettings | null): SsoSettings {
  if (!sso) throw new ApiError(404, { message: 'SSO is not configured.' });
  return sso;
}

function loginError(sso: SsoSettings, reason: string): string {
  return `${sso.uiBaseUrl}/login?ssoError=${encodeURIComponent(reason)}`;
}

function uiUrl(sso: SsoSettings, returnTo: string): string {
  return `${sso.uiBaseUrl}${safePath(returnTo)}`;
}

export function safePath(value: string): string {
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\') || value.includes('://') || /[\u0000-\u001F\u007F]/.test(value)) return '/';
  return value;
}

async function oidcConfiguration(sso: SsoSettings, secret = sso.clientSecret): Promise<oidc.Configuration> {
  const key = JSON.stringify([sso.issuerUrl, sso.clientId, secret]);
  const cached = configurations.get(key);
  if (cached) return cached;
  const execute = sso.issuerUrl.startsWith('http://') ? [oidc.allowInsecureRequests] : undefined;
  const discovered = await oidc.discovery(new URL(sso.issuerUrl), sso.clientId, secret, undefined, execute ? { execute } : undefined);
  configurations.set(key, discovered);
  return discovered;
}

async function authorizationCode(sso: SsoSettings, callback: URL, loginState: LoginState) {
  const secrets = [sso.clientSecret, ...sso.clientSecretPrevious];
  let last: unknown;
  for (const secret of secrets) {
    try {
      return await oidc.authorizationCodeGrant(await oidcConfiguration(sso, secret), callback, {
        pkceCodeVerifier: loginState.codeVerifier, expectedState: loginState.state, expectedNonce: loginState.nonce,
      });
    } catch (error) { last = error; }
  }
  throw last instanceof Error ? last : new Error('Token exchange failed');
}

export class IdentityConflictError extends Error { }
export class InactiveIdentityError extends Error { }

/** Start a link only after reauthentication; callback must still own this exact session. */
export async function initiateSsoLink(prisma: PrismaClient, response: Response, config: AuthenticationConfig,
  session: AccountSession, password: unknown): Promise<string> {
  const sso = requiredSso(config.sso ?? null);
  if (!session.user.passwordHash || !await verifyPassword(password, session.user.passwordHash)) {
    throw new ApiError(422, { currentPassword: ['Current password is incorrect.'] });
  }
  let discovered: oidc.Configuration;
  try { discovered = await oidcConfiguration(sso); }
  catch { throw new ApiError(503, { message: 'SSO is temporarily unavailable. Try again later.' }); }
  return beginAuthorization(prisma, response, config, sso, discovered, '/profile', session);
}

async function beginAuthorization(prisma: PrismaClient, response: Response, config: AuthenticationConfig,
  sso: SsoSettings, discovered: oidc.Configuration, returnTo: string, session?: AccountSession): Promise<string> {
  const codeVerifier = oidc.randomPKCECodeVerifier();
  const state = oidc.randomState();
  const nonce = oidc.randomNonce();
  const expiresAt = Date.now() + LOGIN_STATE_MS;
  let linkAttemptId: string | undefined;
  if (session) {
    linkAttemptId = await usersTransaction(prisma, async tx => {
      const current = await tx.user.findUnique({ where: { id: session.userId } });
      const currentSession = await tx.session.findUnique({ where: { id: session.id } });
      if (!current?.isActive || current.scimDeletedAt || current.passwordHash !== session.user.passwordHash
        || !currentSession || currentSession.expiresAt.getTime() <= Date.now()) throw new ApiError(401, { message: 'Session is no longer active.' });
      if (current.ssoSubject) throw new ApiError(409, { message: 'This account is already linked to SSO.' });
      await tx.ssoLinkAttempt.deleteMany({ where: { OR: [{ expiresAt: { lte: new Date() } }, { sessionId: session.id }] } });
      return (await tx.ssoLinkAttempt.create({ data: {
        userId: current.id, sessionId: session.id, stateHash: tokenHash(state), expiresAt: new Date(expiresAt),
      } })).id;
    });
  }
  const payload = Buffer.from(JSON.stringify({ codeVerifier, state, nonce, returnTo, expiresAt, ...(linkAttemptId ? { linkAttemptId } : {}) } satisfies LoginState)).toString('base64url');
  response.cookie(STATE_COOKIE, hmacSign(payload, sso.sessionSecret), { ...cookieOptions(config), maxAge: LOGIN_STATE_MS });
  return oidc.buildAuthorizationUrl(discovered, {
    redirect_uri: sso.redirectUrl, scope: sso.scopes, code_challenge: await oidc.calculatePKCECodeChallenge(codeVerifier),
    code_challenge_method: 'S256', state, nonce, ...(session ? { prompt: 'login' } : {}),
  }).href;
}

function validLoginState(value: LoginState): boolean {
  return !!value && typeof value.codeVerifier === 'string' && typeof value.state === 'string' && typeof value.nonce === 'string'
    && typeof value.returnTo === 'string' && typeof value.expiresAt === 'number' && value.expiresAt > Date.now()
    && value.expiresAt <= Date.now() + LOGIN_STATE_MS && (value.linkAttemptId === undefined || typeof value.linkAttemptId === 'string');
}

export async function consumeSsoLink(prisma: PrismaClient, sso: SsoSettings, state: Pick<LoginState, 'linkAttemptId' | 'state'>,
  claims: Record<string, unknown>, session?: Pick<AccountSession, 'id' | 'userId'>) {
  return usersTransaction(prisma, tx => consumeSsoLinkTransaction(tx, sso, state, claims, session));
}

async function consumeSsoLinkTransaction(tx: Prisma.TransactionClient, sso: SsoSettings, state: Pick<LoginState, 'linkAttemptId' | 'state'>,
  claims: Record<string, unknown>, session?: Pick<AccountSession, 'id' | 'userId'>) {
  if (!session || !state.linkAttemptId || typeof claims.sub !== 'string' || !claims.sub) throw new IdentityConflictError('invalid link');
  const subject = claims.sub;
  // Serialize logout against acceptance and session rotation in the callback transaction.
  await tx.$queryRaw`SELECT "id" FROM "Session" WHERE "id" = ${session.id}::uuid FOR UPDATE`;
  const attempt = await tx.ssoLinkAttempt.findFirst({ where: {
    id: state.linkAttemptId, stateHash: tokenHash(state.state), userId: session.userId, sessionId: session.id,
    usedAt: null, expiresAt: { gt: new Date() },
  } });
  const activeSession = await tx.session.findFirst({ where: { id: session.id, userId: session.userId, expiresAt: { gt: new Date() } } });
  const user = await tx.user.findUnique({ where: { id: session.userId } });
  if (!attempt || !activeSession || !user?.isActive || user.scimDeletedAt) throw new InactiveIdentityError('link expired or session revoked');
  const objectId = immutableId(claims, sso.scimIdClaim);
  if (user.scimManaged && (!objectId || objectId !== user.scimExternalId)) throw new IdentityConflictError('provisioned identity differs');
  if (user.ssoSubject || await tx.user.findUnique({ where: { ssoIssuer_ssoSubject: { ssoIssuer: sso.issuerUrl, ssoSubject: subject } } })) {
    throw new IdentityConflictError('identity already linked');
  }
  await tx.ssoLinkAttempt.update({ where: { id: attempt.id }, data: { usedAt: new Date() } });
  return tx.user.update({ where: { id: user.id }, data: { ssoIssuer: sso.issuerUrl, ssoSubject: subject, lastLoginAt: new Date() } });
}

export async function upsertUserFromClaims(prisma: PrismaClient, issuer: string, claims: Record<string, unknown>,
  bootstrapEmails: readonly string[], scimIdClaim = 'oid') {
  const sub = typeof claims.sub === 'string' ? claims.sub : '';
  if (!sub) throw new IdentityConflictError('missing sub');
  const email = claims.email_verified === true ? claimEmail(claims) : null;
  const preferred = typeof claims.preferred_username === 'string' ? claims.preferred_username.trim() : '';
  const objectId = immutableId(claims, scimIdClaim);
  const display = claimName(claims, email);
  try {
    return await usersTransaction(prisma, async (tx: Prisma.TransactionClient) => {
      const bySso = await tx.user.findUnique({ where: { ssoIssuer_ssoSubject: { ssoIssuer: issuer, ssoSubject: sub } } });
      const provisioned = !bySso && objectId ? await tx.user.findFirst({ where: { scimExternalId: objectId, scimManaged: true } }) : null;
      const candidate = bySso ?? provisioned;
      if (candidate) {
        if (!candidate.isActive || candidate.scimDeletedAt) throw new InactiveIdentityError('disabled');
        if (candidate.ssoSubject && (candidate.ssoSubject !== sub || candidate.ssoIssuer !== issuer)) throw new IdentityConflictError('already linked');
        const updated = await tx.user.update({ where: { id: candidate.id }, data: {
          ssoIssuer: issuer, ssoSubject: sub, lastLoginAt: new Date(),
          ...(!candidate.scimManaged ? { displayName: display, ...(email ? { email } : {}) } : {}),
        } });
        if (email && bootstrapEmails.includes(email)) await assignRole(tx, updated.id, 'Administrator');
        return updated;
      }
      if (email && await tx.user.findUnique({ where: { email } })) throw new IdentityConflictError('Sign in locally and explicitly link this account');
      const username = await uniqueUsername(tx, email ? usernameFromIdentity(email) : (preferred ? usernameFromLabel(preferred) : 'user'));
      const created = await tx.user.create({ data: { username, email, displayName: display, ssoIssuer: issuer, ssoSubject: sub, lastLoginAt: new Date() } });
      await assignRole(tx, created.id, email && bootstrapEmails.includes(email) ? 'Administrator' : 'Viewer');
      return created;
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new IdentityConflictError('Identity identifier conflict');
    throw error;
  }
}

function immutableId(claims: Record<string, unknown>, claim: string): string | null {
  const value = claims[claim];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function decryptIdToken(sso: SsoSettings, encoded: string): string | undefined {
  for (const secret of [sso.sessionSecret, ...sso.sessionSecretPrevious]) {
    const value = decryptSecret(secret, encoded);
    if (value) return value;
  }
  return undefined;
}

function claimEmail(claims: Record<string, unknown>): string | null {
  const value = typeof claims.email === 'string' ? claims.email : '';
  const email = value.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+$/.test(email) ? email : null;
}

function claimName(claims: Record<string, unknown>, email: string | null): string {
  if (typeof claims.name === 'string' && claims.name.trim()) return claims.name.trim().slice(0, 200);
  if (typeof claims.preferred_username === 'string' && claims.preferred_username.trim()) return claims.preferred_username.trim().slice(0, 200);
  return email ?? 'User';
}
