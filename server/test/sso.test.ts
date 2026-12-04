import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import express from 'express';
import type { SessionDto } from '@stakeout/core';
import { createApp } from '../src/app.ts';
import { bootstrapDatabase } from '../src/bootstrap.ts';
import { createPrisma } from '../src/db/prisma.ts';
import { bootstrapUser, createSession, tokenHash, usersTransaction } from '../src/auth/accounts.ts';
import { consumeSsoLink, IdentityConflictError, InactiveIdentityError, upsertUserFromClaims } from '../src/auth/sso.ts';
import { BUILTIN_ROLE_IDS } from '../src/authorization/assign.ts';
import type { SsoSettings } from '../src/config.ts';
import { withPostgres } from './postgres.ts';

const password = 'initial-password-123';
const origin = 'http://localhost:4200';
const settings = (issuerUrl = 'http://identity.example.test'): SsoSettings => ({
  issuerUrl, clientId: 'stakeout-test', clientSecret: 'client-secret', clientSecretPrevious: [],
  sessionSecret: 'session-secret-that-is-long-enough', sessionSecretPrevious: [],
  redirectUrl: 'http://localhost/callback', postLogoutRedirectUrl: `${origin}/`, uiBaseUrl: origin,
  scopes: 'openid profile email', scimIdClaim: 'oid',
});

test('SSO claims cannot claim local identities; bootstrap requires verified email and provisioning requires immutable identity', { timeout: 180_000 }, async () => {
  await withPostgres(async url => {
    await bootstrapDatabase(url); const prisma = createPrisma(url); const sso = settings();
    try {
      await bootstrapUser(prisma, { bootstrapUsername: 'victim', bootstrapPassword: password });
      const victim = await prisma.user.update({ where: { username: 'victim' }, data: { email: 'victim@example.test' } });
      const forged = await upsertUserFromClaims(prisma, sso.issuerUrl, {
        sub: 'unverified-attacker', preferred_username: 'victim', email: 'victim@example.test', email_verified: false,
      }, ['victim@example.test']);
      assert.notEqual(forged.id, victim.id); assert.equal(forged.email, null); assert.notEqual(forged.username, victim.username);
      assert.equal(await prisma.roleAssignment.count({ where: { assignedUserId: forged.id, roleId: BUILTIN_ROLE_IDS.Administrator } }), 0);
      await assert.rejects(upsertUserFromClaims(prisma, sso.issuerUrl, { sub: 'verified-collision', email: victim.email, email_verified: true }, []), IdentityConflictError);
      const owner = await upsertUserFromClaims(prisma, sso.issuerUrl, { sub: 'verified-owner', email: 'owner@example.test', email_verified: true }, ['owner@example.test']);
      assert.equal(await prisma.roleAssignment.count({ where: { assignedUserId: owner.id, roleId: BUILTIN_ROLE_IDS.Administrator } }), 1);
      const repeat = await upsertUserFromClaims(prisma, sso.issuerUrl, { sub: 'verified-owner', preferred_username: 'changed', email: 'new@example.test', email_verified: true }, []);
      assert.equal(repeat.id, owner.id);
      const provisioned = await prisma.user.create({ data: { username: 'provisioned', displayName: 'Provisioned', email: 'provisioned@example.test', scimManaged: true, scimExternalId: 'stable-id' } });
      await assert.rejects(upsertUserFromClaims(prisma, sso.issuerUrl, { sub: 'missing-id', email: provisioned.email, email_verified: true }, []), IdentityConflictError);
      const linked = await upsertUserFromClaims(prisma, sso.issuerUrl, { sub: 'stable-subject', oid: 'stable-id', email: 'unrelated@example.test', email_verified: true }, []);
      assert.equal(linked.id, provisioned.id); assert.equal(linked.email, provisioned.email);
      await assert.rejects(upsertUserFromClaims(prisma, sso.issuerUrl, { sub: 'replacement-subject', oid: 'stable-id' }, []), IdentityConflictError);
      await prisma.user.update({ where: { id: linked.id }, data: { isActive: false } });
      await assert.rejects(upsertUserFromClaims(prisma, sso.issuerUrl, { sub: 'stable-subject', oid: 'stable-id' }, []), InactiveIdentityError);
      const custom = await prisma.user.create({ data: { username: 'custom', displayName: 'Custom', scimManaged: true, scimExternalId: 'custom-id' } });
      assert.equal((await upsertUserFromClaims(prisma, sso.issuerUrl, { sub: 'custom-sub', immutable_id: 'custom-id' }, [], 'immutable_id')).id, custom.id);
    } finally { await prisma.$disconnect(); }
  });
});

test('SSO links are bound to one active session, expire, reject identity conflicts and consume only once', { timeout: 180_000 }, async () => {
  await withPostgres(async url => {
    await bootstrapDatabase(url); const prisma = createPrisma(url); const sso = settings();
    try {
      await bootstrapUser(prisma, { bootstrapUsername: 'local', bootstrapPassword: password });
      const user = await prisma.user.findUniqueOrThrow({ where: { username: 'local' } });
      const issue = () => usersTransaction(prisma, tx => createSession(tx, user.id));
      const attempt = async (session: { id: string; userId: string }, expiresAt = new Date(Date.now() + 60000)) => {
        const state = randomUUID();
        const row = await prisma.ssoLinkAttempt.create({ data: { userId: user.id, sessionId: session.id, stateHash: tokenHash(state), expiresAt } });
        return { state, linkAttemptId: row.id };
      };
      const { session } = await issue();
      const expired = await attempt(session, new Date(0));
      await assert.rejects(consumeSsoLink(prisma, sso, expired, { sub: 'expired' }, session), InactiveIdentityError);
      const revoked = await issue(); const revokedAttempt = await attempt(revoked.session);
      await prisma.session.delete({ where: { id: revoked.session.id } });
      await assert.rejects(consumeSsoLink(prisma, sso, revokedAttempt, { sub: 'revoked' }, revoked.session), InactiveIdentityError);
      const pending = await attempt(session);
      await assert.rejects(consumeSsoLink(prisma, sso, pending, { sub: 'missing-session' }), IdentityConflictError);
      await assert.rejects(consumeSsoLink(prisma, sso, pending, { sub: 'other-session' }, (await issue()).session), InactiveIdentityError);
      await prisma.user.update({ where: { id: user.id }, data: { isActive: false } });
      await assert.rejects(consumeSsoLink(prisma, sso, pending, { sub: 'disabled-account' }, session), InactiveIdentityError);
      await prisma.user.update({ where: { id: user.id }, data: { isActive: true } });
      const occupied = await upsertUserFromClaims(prisma, sso.issuerUrl, { sub: 'occupied' }, []);
      await assert.rejects(consumeSsoLink(prisma, sso, pending, { sub: occupied.ssoSubject }, session), IdentityConflictError);
      assert.equal((await prisma.ssoLinkAttempt.findUniqueOrThrow({ where: { id: pending.linkAttemptId } })).usedAt, null);
      const linked = await consumeSsoLink(prisma, sso, pending, { sub: 'explicit-subject', email: 'different@example.test', email_verified: true }, session);
      assert.equal(linked.id, user.id); assert.equal(linked.email, user.email); assert.equal(linked.passwordHash, user.passwordHash);
      assert.ok((await prisma.ssoLinkAttempt.findUniqueOrThrow({ where: { id: pending.linkAttemptId } })).usedAt);
      await assert.rejects(consumeSsoLink(prisma, sso, pending, { sub: 'explicit-subject' }, session), InactiveIdentityError);
      assert.equal(await prisma.roleAssignment.count({ where: { assignedUserId: user.id, roleId: BUILTIN_ROLE_IDS.Administrator } }), 1);
    } finally { await prisma.$disconnect(); }
  });
});

test('password-confirmed SSO link completes a real OIDC exchange and rotates the same account session', { timeout: 180_000 }, async () => {
  await withPostgres(async url => {
    await bootstrapDatabase(url); const prisma = createPrisma(url);
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test', use: 'sig', alg: 'RS256' };
    const codes = new Map<string, { nonce: string; challenge: string }>();
    let issuer = '';
    const provider = express(); provider.use(express.urlencoded({ extended: false }));
    provider.get('/.well-known/openid-configuration', (_req, res) => res.json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`, response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'], token_endpoint_auth_methods_supported: ['client_secret_post'], code_challenge_methods_supported: ['S256'] }));
    provider.get('/jwks', (_req, res) => res.json({ keys: [jwk] }));
    provider.get('/authorize', (req, res) => {
      const code = randomUUID(); codes.set(code, { nonce: String(req.query.nonce), challenge: String(req.query.code_challenge) });
      const redirect = new URL(String(req.query.redirect_uri)); redirect.searchParams.set('code', code); redirect.searchParams.set('state', String(req.query.state)); res.redirect(redirect.href);
    });
    provider.post('/token', (req, res) => {
      const saved = codes.get(req.body.code);
      if (!saved || createHash('sha256').update(req.body.code_verifier ?? '').digest('base64url') !== saved.challenge) { res.status(400).json({ error: 'invalid_grant' }); return; }
      codes.delete(req.body.code);
      const now = Math.floor(Date.now() / 1000);
      const head = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test' })).toString('base64url');
      const payload = Buffer.from(JSON.stringify({ iss: issuer, sub: 'linked-provider-subject', aud: 'stakeout-test', iat: now, exp: now + 300, nonce: saved.nonce, email: 'provider@example.test', email_verified: true })).toString('base64url');
      const input = `${head}.${payload}`;
      res.json({ access_token: randomUUID(), token_type: 'Bearer', id_token: `${input}.${sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}` });
    });
    const idp = provider.listen(0, '127.0.0.1'); await once(idp, 'listening');
    const idpAddress = idp.address(); assert.ok(idpAddress && typeof idpAddress !== 'string'); issuer = `http://127.0.0.1:${idpAddress.port}`;
    const sso = settings(issuer);
    await bootstrapUser(prisma, { bootstrapUsername: 'local', bootstrapPassword: password });
    const server = createApp({ prisma, config: { production: false, corsOrigin: origin, trustProxy: false, sso } }).listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); assert.ok(address && typeof address !== 'string'); const base = `http://127.0.0.1:${address.port}`; sso.redirectUrl = `${base}/sso/callback`;
    try {
      const login = await fetch(`${base}/auth/login`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'local', password }) });
      assert.equal(login.status, 200); const dto = await login.json() as SessionDto; const cookie = login.headers.getSetCookie()[0].split(';')[0];
      const post = (currentPassword: string) => fetch(`${base}/users/me/sso/link`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': dto.csrfToken }, body: JSON.stringify({ currentPassword }) });
      assert.equal((await post('wrong')).status, 422);
      const started = await post(password); assert.equal(started.status, 200, await started.clone().text());
      const stateCookie = started.headers.getSetCookie()[0].split(';')[0]; const { authorizationUrl } = await started.json() as { authorizationUrl: string };
      assert.equal(new URL(authorizationUrl).searchParams.get('prompt'), 'login');
      const authorized = await fetch(authorizationUrl, { redirect: 'manual' }); assert.equal(authorized.status, 302);
      const callback = await fetch(authorized.headers.get('location')!, { redirect: 'manual', headers: { Cookie: `${cookie}; ${stateCookie}` } });
      assert.equal(callback.status, 302); assert.equal(callback.headers.get('location'), `${origin}/profile?ssoLinked=true`);
      const replacement = callback.headers.getSetCookie().find(value => value.startsWith('stakeout_session='))!.split(';')[0];
      assert.notEqual(replacement, cookie);
      const restored = await fetch(`${base}/auth/session`, { headers: { Cookie: replacement } }); const next = await restored.json() as SessionDto;
      assert.equal(next.user.id, dto.user.id); assert.equal(next.user.ssoLinked, true); assert.equal(next.authMethod, 'sso');
      assert.equal((await fetch(`${base}/auth/session`, { headers: { Cookie: cookie } })).status, 401);
      assert.equal(await prisma.ssoLinkAttempt.count({ where: { userId: dto.user.id, usedAt: { not: null } } }), 1);
    } finally {
      server.closeAllConnections(); idp.closeAllConnections();
      await Promise.all([new Promise<void>(resolve => server.close(() => resolve())), new Promise<void>(resolve => idp.close(() => resolve()))]); await prisma.$disconnect();
    }
  });
});
