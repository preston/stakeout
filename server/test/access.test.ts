// Author: Preston Lee

import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { SessionDto } from '@stakeout/core';
import { createApp } from '../src/app.ts';
import { bootstrapDatabase } from '../src/bootstrap.ts';
import { createPrisma } from '../src/db/prisma.ts';
import { bootstrapUser } from '../src/auth/accounts.ts';
import { ADMINISTRATORS_GROUP_ID, BUILTIN_ROLE_IDS } from '../src/authorization/assign.ts';
import { withPostgres } from './postgres.ts';

const password = 'initial-password-123';
const origin = 'http://localhost:4200';
const scimToken = 'stakeout-development-scim-token-32';

async function listen(options: { scim?: boolean } = {}) {
  return withPostgres(async url => {
    await bootstrapDatabase(url);
    const prisma = createPrisma(url);
    await bootstrapUser(prisma, { bootstrapUsername: 'admin', bootstrapPassword: password });
    const server = createApp({ prisma, config: {
      production: false, corsOrigin: origin, trustProxy: false,
      scimBearerTokens: options.scim ? [scimToken] : [],
      sso: null,
    } }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    const request = (path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) => fetch(`${base}${path}`, {
      method, headers: { Accept: 'application/json', Origin: origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const login = async () => {
      const response = await request('/auth/login', 'POST', { username: 'admin', password });
      assert.equal(response.status, 200);
      const dto = await response.json() as SessionDto;
      return { cookie: response.headers.get('set-cookie')!.split(';')[0], dto };
    };
    try { await optionsAction({ prisma, request, login }); }
    finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await prisma.$disconnect(); }
  });
}

let optionsAction: (context: {
  prisma: ReturnType<typeof createPrisma>;
  request: (path: string, method?: string, body?: unknown, headers?: Record<string, string>) => Promise<Response>;
  login: () => Promise<{ cookie: string; dto: SessionDto }>;
}) => Promise<void>;

function run(scim: boolean, action: typeof optionsAction) {
  optionsAction = action;
  return listen({ scim });
}

test('rbac merges group roles and protects the last administrator', { timeout: 180_000 }, async () => {
  await run(false, async ({ prisma, request, login }) => {
    const admin = await login();
    const auth = { Cookie: admin.cookie, 'X-CSRF-Token': admin.dto.csrfToken };
    const providers = await request('/auth/providers');
    assert.deepEqual(await providers.json(), { local: true, sso: false });
    assert.equal((await request('/sso/login')).status, 404);
    const created = await request('/admin/users', 'POST', { username: 'operator', displayName: 'Operator', password }, auth);
    assert.equal(created.status, 201);
    const operatorRole = await prisma.role.findUniqueOrThrow({ where: { name: 'Operator' } });
    const viewer = await prisma.user.findUniqueOrThrow({ where: { username: 'operator' } });
    const viewerSession = await loginAs(request, 'operator');
    assert.equal((await request('/dashboards', 'POST', { name: 'No' }, { Cookie: viewerSession.cookie, 'X-CSRF-Token': viewerSession.dto.csrfToken })).status, 403);
    const group = await request('/rbac/groups', 'POST', { name: 'Operators', description: 'Dashboard editors' }, auth);
    assert.equal(group.status, 201);
    const groupBody = await group.json() as { id: string };
    assert.equal((await request('/rbac/memberships', 'POST', { groupId: groupBody.id, userId: viewer.id }, auth)).status, 201);
    assert.equal((await request('/rbac/assignments', 'POST', { roleId: operatorRole.id, groupId: groupBody.id }, auth)).status, 201);
    const operator = await loginAs(request, 'operator');
    assert.equal(operator.dto.permissions['stakeout.dashboard.manage'], true);
    assert.equal(operator.dto.permissions['stakeout.system.manage'], false);
    assert.equal((await request('/dashboards', 'POST', { name: 'Operated' }, { Cookie: operator.cookie, 'X-CSRF-Token': operator.dto.csrfToken })).status, 201);
    assert.equal((await request('/alert-destinations', 'GET', undefined, { Cookie: operator.cookie })).status, 200);
    assert.equal((await request('/admin/alert-destinations', 'GET', undefined, { Cookie: operator.cookie })).status, 403);
    assert.equal((await request('/admin/alert-destinations', 'POST', { name: 'Webhook', kind: 'slack', config: { url: 'https://example.test/hook' } }, { Cookie: operator.cookie, 'X-CSRF-Token': operator.dto.csrfToken })).status, 403);
    await prisma.groupMember.updateMany({ where: { userId: admin.dto.user.id }, data: { isActive: false, removedAt: new Date() } });
    const direct = await prisma.roleAssignment.findFirstOrThrow({ where: { assignedUserId: admin.dto.user.id, role: { name: 'Administrator' } } });
    assert.equal((await request(`/rbac/assignments/${direct.id}`, 'DELETE', undefined, auth)).status, 422);
    const bare = await prisma.user.create({ data: { username: 'bare', displayName: 'Bare' } });
    await prisma.$executeRaw`
      INSERT INTO "RoleAssignment" ("id", "roleId", "assignedUserId")
      SELECT gen_random_uuid(), '00000000-0000-4000-8000-000000000001', u."id"
      FROM "User" u
      WHERE NOT EXISTS (SELECT 1 FROM "RoleAssignment" existing WHERE existing."assignedUserId" = u."id")`;
    assert.ok(await prisma.roleAssignment.findFirst({ where: { assignedUserId: bare.id, role: { name: 'Administrator' } } }));
  });
});

async function loginAs(request: (path: string, method?: string, body?: unknown, headers?: Record<string, string>) => Promise<Response>, username: string) {
  const response = await request('/auth/login', 'POST', { username, password });
  assert.equal(response.status, 200, await response.clone().text());
  return { cookie: response.headers.get('set-cookie')!.split(';')[0], dto: await response.json() as SessionDto };
}

test('scim provisions users and groups only when a bearer token is configured', { timeout: 180_000 }, async () => {
  await run(false, async ({ request }) => {
    assert.equal((await request('/scim/v2/Users', 'GET', undefined, { Accept: 'application/scim+json' })).status, 503);
  });
  await run(true, async ({ prisma, request }) => {
    const headers = { Authorization: `Bearer ${scimToken}`, Accept: 'application/scim+json', 'Content-Type': 'application/scim+json' };
    assert.equal((await request('/scim/v2/ServiceProviderConfig', 'GET', undefined, headers)).status, 200);
    assert.equal((await request('/scim/v2/Users', 'GET', undefined, { Authorization: 'Bearer nope', Accept: 'application/scim+json' })).status, 401);
    const before = await request('/scim/v2/Users', 'GET', undefined, headers);
    assert.equal((await before.json() as { Resources: { userName: string }[] }).Resources.some(user => user.userName === 'admin'), false);
    const admin = await prisma.user.findUniqueOrThrow({ where: { username: 'admin' } });
    const administrators = await prisma.accessGroup.findUniqueOrThrow({ where: { name: 'Administrators' } });
    assert.equal((await request(`/scim/v2/Users/${admin.scimResourceId}`, 'DELETE', undefined, headers)).status, 404);
    assert.equal((await request(`/scim/v2/Groups/${administrators.scimResourceId}`, 'DELETE', undefined, headers)).status, 404);
    assert.equal((await request('/scim/v2/Groups', 'POST', { displayName: 'Administrators' }, headers)).status, 409);
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: admin.id } })).isActive, true);
    assert.equal((await prisma.accessGroup.findUniqueOrThrow({ where: { id: administrators.id } })).scimManaged, false);
    const created = await request('/scim/v2/Users', 'POST', {
      userName: 'ada@localhost', displayName: 'Ada', active: true, externalId: 'ada-external', emails: [{ value: 'ada@localhost', primary: true }],
    }, headers);
    assert.equal(created.status, 201);
    const user = await created.json() as { id: string; userName: string };
    assert.equal(user.userName, 'ada@localhost');
    assert.equal((await prisma.user.findFirstOrThrow({ where: { scimResourceId: user.id } })).username, 'ada');
    assert.equal((await request('/scim/v2/Users', 'POST', {
      userName: 'ada@localhost', displayName: 'Ada', active: true, externalId: 'ada-external', emails: [{ value: 'ada@localhost', primary: true }],
    }, headers)).status, 409);
    const listed = await request('/scim/v2/Users?filter=userName%20eq%20%22ada%40localhost%22', 'GET', undefined, headers);
    assert.equal((await listed.json() as { totalResults: number }).totalResults, 1);
    assert.equal((await request(`/scim/v2/Users/${user.id}`, 'PATCH', { Operations: [{ op: 'replace', path: 'active', value: false }] }, headers)).status, 200);
    assert.equal((await prisma.user.findFirstOrThrow({ where: { scimResourceId: user.id } })).isActive, false);
    const group = await request('/scim/v2/Groups', 'POST', { displayName: 'Analysts', members: [{ value: user.id }] }, headers);
    assert.equal(group.status, 201);
    const groupBody = await group.json() as { id: string; members: { value: string }[] };
    assert.deepEqual(groupBody.members.map(member => member.value), [user.id]);
    assert.equal((await request(`/scim/v2/Groups/${groupBody.id}`, 'DELETE', undefined, headers)).status, 204);
    assert.equal((await prisma.accessGroup.findFirstOrThrow({ where: { scimResourceId: groupBody.id } })).isActive, false);
  });
});

test('built-in role and bootstrap group renames preserve identity and cannot delete built-in roles', { timeout: 180_000 }, async () => {
  await run(false, async ({ prisma, request, login }) => {
    const admin = await login();
    const auth = { Cookie: admin.cookie, 'X-CSRF-Token': admin.dto.csrfToken };
    assert.equal((await request(`/rbac/roles/${BUILTIN_ROLE_IDS.Viewer}`, 'PATCH', { name: 'Reader' }, auth)).status, 200);
    assert.equal((await request(`/rbac/roles/${BUILTIN_ROLE_IDS.Administrator}`, 'PATCH', { name: 'Owner' }, auth)).status, 200);
    await prisma.accessGroup.update({ where: { id: ADMINISTRATORS_GROUP_ID }, data: { name: 'Owners' } });
    assert.equal((await request('/admin/users', 'POST', { username: 'reader', displayName: 'Reader', password }, auth)).status, 201);
    const reader = await prisma.user.findUniqueOrThrow({ where: { username: 'reader' } });
    assert.ok(await prisma.roleAssignment.findFirst({ where: { assignedUserId: reader.id, roleId: BUILTIN_ROLE_IDS.Viewer } }));
    await bootstrapUser(prisma, { bootstrapUsername: 'newadmin', bootstrapPassword: password });
    const next = await prisma.user.findUniqueOrThrow({ where: { username: 'newadmin' } });
    assert.ok(await prisma.groupMember.findUnique({ where: { accessGroupId_userId: { accessGroupId: ADMINISTRATORS_GROUP_ID, userId: next.id } } }));
    for (const id of Object.values(BUILTIN_ROLE_IDS)) assert.equal((await request(`/rbac/roles/${id}`, 'DELETE', undefined, auth)).status, 422);
  });
});

test('SCIM applies membership PATCH in order, rolls back invalid operations and replaces omitted membership', { timeout: 180_000 }, async () => {
  await run(true, async ({ request }) => {
    const headers = { Authorization: `Bearer ${scimToken}`, Accept: 'application/scim+json', 'Content-Type': 'application/scim+json' };
    const users: { id: string }[] = [];
    for (const userName of ['one', 'two']) {
      const response = await request('/scim/v2/Users', 'POST', { userName }, headers);
      assert.equal(response.status, 201); users.push(await response.json() as { id: string });
    }
    const created = await request('/scim/v2/Groups', 'POST', { displayName: 'Ordered', members: [{ value: users[0].id }] }, headers);
    assert.equal(created.status, 201);
    const { id } = await created.json() as { id: string };
    const members = async (response: Response) => {
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json() as { members: { value: string }[] }).members.map(member => member.value).sort();
    };
    const patch = (Operations: unknown[]) => request(`/scim/v2/Groups/${id}`, 'PATCH', { Operations }, headers);
    assert.deepEqual(await members(await patch([
      { op: 'remove', path: 'members' }, { op: 'add', path: 'members', value: [{ value: users[1].id }] },
    ])), [users[1].id]);
    assert.deepEqual(await members(await patch([
      { op: 'add', path: 'members', value: [{ value: users[0].id }] },
      { op: 'remove', path: `members[value eq "${users[1].id}"]` },
    ])), [users[0].id]);
    assert.equal((await patch([
      { op: 'replace', path: 'members', value: [] }, { op: 'replace', path: 'unknown', value: 'invalid' },
    ])).status, 400);
    assert.deepEqual(await members(await request(`/scim/v2/Groups/${id}`, 'GET', undefined, headers)), [users[0].id]);
    assert.deepEqual(await members(await patch([{ op: 'replace', path: 'members', value: [] }])), []);
    await patch([{ op: 'add', path: 'members', value: [{ value: users[0].id }] }]);
    assert.deepEqual(await members(await request(`/scim/v2/Groups/${id}`, 'PUT', { displayName: 'Replaced' }, headers)), []);
  });
});

test('SCIM usernames are case insensitive, count=0 is empty and identifier collisions never adopt local users', { timeout: 180_000 }, async () => {
  await run(true, async ({ request, prisma }) => {
    const headers = { Authorization: `Bearer ${scimToken}`, Accept: 'application/scim+json', 'Content-Type': 'application/scim+json' };
    const create = (body: unknown) => request('/scim/v2/Users', 'POST', body, headers);
    const first = await create({ userName: 'Alice', externalId: 'immutable-alice' });
    assert.equal(first.status, 201); const alice = await first.json() as { id: string };
    const second = await create({ userName: 'Bob' }); assert.equal(second.status, 201); const bob = await second.json() as { id: string };
    const conflict = await create({ userName: 'ALICE' });
    assert.equal(conflict.status, 409); assert.equal((await conflict.json() as { scimType: string }).scimType, 'uniqueness');
    for (const [method, body] of [
      ['PUT', { userName: 'aLiCe' }], ['PATCH', { Operations: [{ op: 'replace', path: 'userName', value: 'ALIce' }] }],
      ['PATCH', { Operations: [{ op: 'replace', path: 'externalId', value: 'immutable-alice' }] }],
    ] as const) assert.equal((await request(`/scim/v2/Users/${bob.id}`, method, body, headers)).status, 409);
    assert.equal((await request(`/scim/v2/Users/${bob.id}`, 'PATCH', { Operations: [
      { op: 'replace', path: 'userName', value: 'ALIce' }, { op: 'replace', path: 'userName', value: 'Bob' },
    ] }, headers)).status, 409);
    const filtered = await request('/scim/v2/Users?filter=userName%20eq%20%22aLiCe%22', 'GET', undefined, headers);
    assert.equal((await filtered.json() as { totalResults: number }).totalResults, 1);
    for (const kind of ['Users', 'Groups']) {
      const empty = await request(`/scim/v2/${kind}?count=0`, 'GET', undefined, headers);
      assert.equal(empty.status, 200); const dto = await empty.json() as { Resources: unknown[]; itemsPerPage: number };
      assert.deepEqual(dto.Resources, []); assert.equal(dto.itemsPerPage, 0);
    }
    const admin = await prisma.user.findUniqueOrThrow({ where: { username: 'admin' } });
    await prisma.user.update({ where: { id: admin.id }, data: { email: 'owner@example.test' } });
    assert.equal((await create({ userName: 'forged', emails: [{ value: 'owner@example.test' }] })).status, 409);
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: admin.id } })).scimManaged, false);
    await prisma.$transaction(async tx => {
      const user = await tx.user.findFirstOrThrow({ where: { scimResourceId: alice.id } });
      await tx.session.create({ data: { userId: user.id, tokenHash: 'a'.repeat(64), csrfToken: 'b'.repeat(64), expiresAt: new Date(Date.now() + 60000) } });
    });
    assert.equal((await request(`/scim/v2/Users/${alice.id}`, 'PATCH', { Operations: [
      { op: 'replace', path: 'active', value: false }, { op: 'replace', path: 'active', value: true },
    ] }, headers)).status, 200);
    assert.equal(await prisma.session.count({ where: { user: { scimResourceId: alice.id } } }), 0);
    assert.equal((await prisma.user.findFirstOrThrow({ where: { scimResourceId: alice.id } })).isActive, true);
  });
});
