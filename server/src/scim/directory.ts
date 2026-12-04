// Author: Preston Lee

import type { Prisma, PrismaClient, User, AccessGroup } from '@prisma/client';
import { usersTransaction } from '../auth/accounts.ts';
import { normalizeEmail, uniqueUsername, usernameFromIdentity } from '../auth/identity.ts';
import { assignRole } from '../authorization/assign.ts';
import { ScimError } from './errors.ts';

const USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User';
const GROUP_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:Group';
const LIST_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const managedUser = { scimManaged: true, scimDeletedAt: null };
const managedGroup = { scimManaged: true, isActive: true, scimDeletedAt: null };

function resourceId(id: string, label: string): string {
  if (!UUID.test(id)) throw new ScimError(404, undefined, `${label} not found`);
  return id;
}

type Db = Prisma.TransactionClient;

export interface Page { startIndex: number; count: number; }

export function pageOf(query: object): Page {
  const record = query as Record<string, unknown>;
  const startIndex = positive(record.startIndex, 1);
  const count = Math.min(nonnegative(record.count, 100), 200);
  return { startIndex, count };
}

function positive(value: unknown, fallback: number): number {
  const parsed = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : fallback;
  if (!Number.isSafeInteger(parsed) || parsed < 1) return fallback;
  return parsed;
}

function nonnegative(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed < 0) throw new ScimError(400, 'invalidValue', 'count must be a nonnegative integer');
  return parsed;
}

export function eqFilter(filter: string | undefined): { field: string; value: string } | null {
  if (!filter?.trim()) return null;
  const match = /^\s*([A-Za-z][\w.]*)\s+eq\s+"([^"]*)"\s*$/.exec(filter);
  if (!match) throw new ScimError(400, 'invalidFilter', 'Only a single eq filter is supported.');
  return { field: match[1].toLowerCase(), value: match[2] };
}

export async function listUsers(prisma: PrismaClient, filter: string | undefined, base: string, page: Page) {
  const where = userWhere(eqFilter(filter));
  const [totalResults, users] = await Promise.all([
    prisma.user.count({ where }),
    prisma.user.findMany({ where, orderBy: { username: 'asc' }, skip: page.startIndex - 1, take: page.count }),
  ]);
  return list(totalResults, page, users.map(user => userResource(user, base)));
}

export async function getUser(prisma: PrismaClient, id: string, base: string) {
  const user = await prisma.user.findFirst({ where: { scimResourceId: resourceId(id, 'User'), ...managedUser } });
  if (!user) throw new ScimError(404, undefined, 'User not found');
  return userResource(user, base);
}

export async function createUser(prisma: PrismaClient, body: Record<string, unknown>, base: string) {
  const input = readUser(body);
  const saved = await usersTransaction(prisma, async tx => {
    const matches = await findProvisionedUsers(tx, input);
    if (matches.length > 1) throw new ScimError(409, 'uniqueness', 'Provisioning identifiers match different users');
    const existing = matches[0];
    if (existing && !existing.scimManaged) throw new ScimError(409, 'uniqueness', 'Provisioning identifiers belong to an account that is not SCIM-managed');
    if (existing?.scimManaged && !existing.scimDeletedAt) throw new ScimError(409, 'uniqueness', 'SCIM user already exists');
    if (existing?.scimDeletedAt && (!existing.scimExternalId || existing.scimExternalId !== input.externalId)) {
      throw new ScimError(409, 'uniqueness', 'Archived identity requires its original externalId for reprovisioning');
    }
    if (existing) return updateUserRecord(tx, existing, input, true);
    await assertUserIdentifiers(tx, input);
    const username = await uniqueUsername(tx, usernameFromIdentity(input.email ?? input.userName));
    const created = await tx.user.create({ data: {
      username, email: input.email, displayName: input.displayName, scimUsername: input.userName,
      scimExternalId: input.externalId, scimManaged: true, isActive: input.active,
    } });
    await assignRole(tx, created.id, 'Viewer');
    return created;
  });
  return { status: 201 as const, body: userResource(saved, base) };
}

export async function replaceUser(prisma: PrismaClient, id: string, body: Record<string, unknown>, base: string) {
  const input = readUser(body);
  const saved = await usersTransaction(prisma, async tx => {
    const current = await tx.user.findFirst({ where: { scimResourceId: resourceId(id, 'User'), ...managedUser } });
    if (!current) throw new ScimError(404, undefined, 'User not found');
    return updateUserRecord(tx, current, input);
  });
  return userResource(saved, base);
}

export async function patchUser(prisma: PrismaClient, id: string, body: Record<string, unknown>, base: string) {
  const saved = await usersTransaction(prisma, async tx => {
    let current = await tx.user.findFirst({ where: { scimResourceId: resourceId(id, 'User'), ...managedUser } });
    if (!current) throw new ScimError(404, undefined, 'User not found');
    for (const operation of operations(body)) current = await updateUserRecord(tx, current, applyUserPatch(current, [operation]));
    return current;
  });
  return userResource(saved, base);
}

export async function deleteUser(prisma: PrismaClient, id: string): Promise<void> {
  await usersTransaction(prisma, async tx => {
    const user = await tx.user.findFirst({ where: { scimResourceId: resourceId(id, 'User'), ...managedUser } });
    if (!user) throw new ScimError(404, undefined, 'User not found');
    await tx.session.deleteMany({ where: { userId: user.id } });
    await tx.groupMember.updateMany({ where: { userId: user.id, isActive: true }, data: { isActive: false, removedAt: new Date() } });
    await tx.user.update({ where: { id: user.id }, data: { isActive: false, scimDeletedAt: new Date(), scimManaged: true } });
  });
}

export async function listGroups(prisma: PrismaClient, filter: string | undefined, base: string, page: Page) {
  const where = groupWhere(eqFilter(filter));
  const [totalResults, groups] = await Promise.all([
    prisma.accessGroup.count({ where }),
    prisma.accessGroup.findMany({ where, orderBy: { name: 'asc' }, skip: page.startIndex - 1, take: page.count, include: { members: { where: { isActive: true }, include: { user: true } } } }),
  ]);
  return list(totalResults, page, groups.map(group => groupResource(group, base)));
}

export async function getGroup(prisma: PrismaClient, id: string, base: string) {
  const group = await prisma.accessGroup.findFirst({ where: { scimResourceId: resourceId(id, 'Group'), ...managedGroup }, include: { members: { where: { isActive: true }, include: { user: true } } } });
  if (!group) throw new ScimError(404, undefined, 'Group not found');
  return groupResource(group, base);
}

export async function createGroup(prisma: PrismaClient, body: Record<string, unknown>, base: string) {
  const input = readGroup(body);
  const saved = await usersTransaction(prisma, async tx => {
    const matches = await tx.accessGroup.findMany({ where: { OR: [
      { name: input.displayName },
      ...(input.externalId ? [{ scimExternalId: input.externalId }] : []),
    ] } });
    if (matches.length > 1) throw new ScimError(409, 'uniqueness', 'Provisioning identifiers match different groups');
    const candidate = matches[0];
    if (candidate?.isActive && !candidate.scimDeletedAt) throw new ScimError(409, 'uniqueness', 'Group displayName or externalId already exists');
    if (candidate && (!candidate.scimExternalId || candidate.scimExternalId !== input.externalId)) {
      throw new ScimError(409, 'uniqueness', 'Archived group requires its original externalId for reprovisioning');
    }
    const group = candidate
      ? await tx.accessGroup.update({ where: { id: candidate.id }, data: { name: input.displayName, scimExternalId: input.externalId, scimManaged: true, isActive: true, scimDeletedAt: null } })
      : await tx.accessGroup.create({ data: { name: input.displayName, scimExternalId: input.externalId, scimManaged: true, isActive: true } });
    await replaceMembers(tx, group.id, input.members);
    return tx.accessGroup.findUniqueOrThrow({ where: { id: group.id }, include: { members: { where: { isActive: true }, include: { user: true } } } });
  });
  return { status: 201 as const, body: groupResource(saved, base) };
}

export async function replaceGroup(prisma: PrismaClient, id: string, body: Record<string, unknown>, base: string) {
  const input = readGroup(body);
  const saved = await usersTransaction(prisma, async tx => {
    const current = await tx.accessGroup.findFirst({ where: { scimResourceId: resourceId(id, 'Group'), ...managedGroup } });
    if (!current) throw new ScimError(404, undefined, 'Group not found');
    const updated = await tx.accessGroup.update({ where: { id: current.id }, data: {
      name: await groupName(tx, input.displayName, current.id), scimExternalId: input.externalId,
    } });
    await replaceMembers(tx, updated.id, input.members);
    return tx.accessGroup.findUniqueOrThrow({ where: { id: updated.id }, include: { members: { where: { isActive: true }, include: { user: true } } } });
  });
  return groupResource(saved, base);
}

export async function patchGroup(prisma: PrismaClient, id: string, body: Record<string, unknown>, base: string) {
  const saved = await usersTransaction(prisma, async tx => {
    let group = await tx.accessGroup.findFirst({ where: { scimResourceId: resourceId(id, 'Group'), ...managedGroup } });
    if (!group) throw new ScimError(404, undefined, 'Group not found');
    for (const operation of operations(body)) {
      const op = operation.op.toLowerCase();
      const path = (operation.path ?? '').toLowerCase();
      if (!path && op !== 'remove' && isRecord(operation.value)) {
        for (const key of Object.keys(operation.value)) {
          if (!['displayName', 'members', 'externalId'].includes(key)) throw unsupported(key);
        }
        const value = operation.value;
        if ('displayName' in value) group = await tx.accessGroup.update({ where: { id: group.id }, data: { name: await groupName(tx, requiredText(value.displayName, 'displayName'), group.id) } });
        if ('externalId' in value) group = await tx.accessGroup.update({ where: { id: group.id }, data: { scimExternalId: optionalText(value.externalId, 'externalId') } });
        if ('members' in value) {
          if (op === 'add') await addMembers(tx, group.id, memberIds(value.members));
          else await replaceMembers(tx, group.id, memberIds(value.members));
        }
      } else if (path === 'displayname' && op !== 'remove') {
        group = await tx.accessGroup.update({ where: { id: group.id }, data: { name: await groupName(tx, requiredText(operation.value, 'displayName'), group.id) } });
      } else if (path === 'externalid') {
        group = await tx.accessGroup.update({ where: { id: group.id }, data: { scimExternalId: op === 'remove' ? null : optionalText(operation.value, 'externalId') } });
      } else if (path === 'members') {
        if (op === 'replace') await replaceMembers(tx, group.id, memberIds(operation.value));
        else if (op === 'add') await addMembers(tx, group.id, memberIds(operation.value));
        else await replaceMembers(tx, group.id, []);
      } else if (op === 'remove' && /^members\[value eq "[^"]+"\]$/i.test(operation.path ?? '')) {
        await removeMembers(tx, group.id, memberIds(undefined, operation.path));
      } else throw unsupported(operation.path);
    }
    return tx.accessGroup.findUniqueOrThrow({ where: { id: group.id }, include: { members: { where: { isActive: true }, include: { user: true } } } });
  });
  return groupResource(saved, base);
}

export async function deleteGroup(prisma: PrismaClient, id: string): Promise<void> {
  await usersTransaction(prisma, async tx => {
    const group = await tx.accessGroup.findFirst({ where: { scimResourceId: resourceId(id, 'Group'), ...managedGroup } });
    if (!group) throw new ScimError(404, undefined, 'Group not found');
    await tx.groupMember.updateMany({ where: { accessGroupId: group.id, isActive: true }, data: { isActive: false, removedAt: new Date() } });
    await tx.accessGroup.update({ where: { id: group.id }, data: { isActive: false, scimDeletedAt: new Date(), scimManaged: true } });
  });
}

function list(totalResults: number, page: Page, Resources: unknown[]) {
  return { schemas: [LIST_SCHEMA], totalResults, startIndex: page.startIndex, itemsPerPage: Resources.length, Resources };
}

function userResource(user: User, base: string) {
  return {
    schemas: [USER_SCHEMA], id: user.scimResourceId, externalId: user.scimExternalId ?? undefined,
    userName: user.scimUsername ?? user.username, displayName: user.displayName,
    name: { formatted: user.displayName }, active: user.isActive && !user.scimDeletedAt,
    emails: user.email ? [{ value: user.email, primary: true }] : [],
    meta: { resourceType: 'User', location: `${base}/Users/${user.scimResourceId}`, created: user.createdAt.toISOString(), lastModified: user.updatedAt.toISOString() },
  };
}

function groupResource(group: AccessGroup & { members: { user: User }[] }, base: string) {
  return {
    schemas: [GROUP_SCHEMA], id: group.scimResourceId, externalId: group.scimExternalId ?? undefined, displayName: group.name,
    members: group.members.map(member => ({ value: member.user.scimResourceId, display: member.user.scimUsername ?? member.user.username })),
    meta: { resourceType: 'Group', location: `${base}/Groups/${group.scimResourceId}`, created: group.createdAt.toISOString(), lastModified: group.updatedAt.toISOString() },
  };
}

interface UserInput { userName: string; displayName: string; email: string | null; externalId: string | null; active: boolean; }

function scimEmail(value: string): string | null {
  try {
    const email = normalizeEmail(value);
    if (!email) throw new ScimError(400, 'invalidValue', 'Invalid email');
    return email;
  } catch (error) {
    if (error instanceof ScimError) throw error;
    throw new ScimError(400, 'invalidValue', 'Invalid email');
  }
}

function emailFrom(emails: unknown[]): string | null {
  const primary = emails.find(email => isRecord(email) && email.primary === true && typeof email.value === 'string')
    ?? emails.find(email => isRecord(email) && typeof email.value === 'string');
  return isRecord(primary) && typeof primary.value === 'string' ? scimEmail(primary.value) : null;
}

function readUser(body: Record<string, unknown>): UserInput {
  const userName = requiredText(body.userName, 'userName');
  if (body.active !== undefined && typeof body.active !== 'boolean') throw new ScimError(400, 'invalidValue', 'active must be a boolean');
  const emails = Array.isArray(body.emails) ? body.emails : [];
  const primary = emails.find(email => isRecord(email) && email.primary === true && typeof email.value === 'string')
    ?? emails.find(email => isRecord(email) && typeof email.value === 'string');
  const emailValue = isRecord(primary) && typeof primary.value === 'string' ? primary.value : (userName.includes('@') ? userName : null);
  const name = isRecord(body.name) && typeof body.name.formatted === 'string' ? body.name.formatted : undefined;
  const displayName = typeof body.displayName === 'string' && body.displayName.trim() ? body.displayName.trim()
    : name?.trim() || userName;
  return { userName, displayName: displayName.slice(0, 200), email: emailValue ? scimEmail(emailValue) : null,
    externalId: typeof body.externalId === 'string' && body.externalId.trim() ? body.externalId.trim() : null,
    active: body.active !== false };
}

async function findProvisionedUsers(tx: Db, input: UserInput): Promise<User[]> {
  return tx.user.findMany({ where: { OR: [
    ...(input.externalId ? [{ scimExternalId: input.externalId }] : []),
    ...(input.email ? [{ email: input.email }] : []),
    { scimUsername: { equals: input.userName, mode: 'insensitive' } },
  ] } });
}

async function updateUserRecord(tx: Db, user: User, input: UserInput, revive = false): Promise<User> {
  await assertUserIdentifiers(tx, input, user.id);
  if (!input.active) await tx.session.deleteMany({ where: { userId: user.id } });
  return tx.user.update({ where: { id: user.id }, data: {
    displayName: input.displayName, email: input.email, scimUsername: input.userName, scimManaged: true, isActive: input.active,
    scimExternalId: input.externalId,
    ...(revive || input.active ? { scimDeletedAt: null } : {}),
  } });
}

async function assertUserIdentifiers(tx: Db, input: UserInput, exceptId?: string): Promise<void> {
  const conflict = await tx.user.findFirst({ where: {
    ...(exceptId ? { id: { not: exceptId } } : {}), OR: [
      { scimUsername: { equals: input.userName, mode: 'insensitive' } },
      ...(input.email ? [{ email: input.email }] : []),
      ...(input.externalId ? [{ scimExternalId: input.externalId }] : []),
    ],
  } });
  if (conflict) throw new ScimError(409, 'uniqueness', 'A provisioning identifier is already in use');
}

function requiredText(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 200) throw new ScimError(400, 'invalidValue', `${field} must contain 1 to 200 characters`);
  return value.trim();
}

function optionalText(value: unknown, field: string): string | null {
  return value == null || value === '' ? null : requiredText(value, field);
}

function unsupported(path?: string): ScimError {
  return new ScimError(400, 'invalidPath', `Unsupported PATCH target ${path || '(missing path)'}`);
}

function applyUserPatch(user: User, ops: Operation[]): UserInput {
  const next: UserInput = { displayName: user.displayName, email: user.email, userName: user.scimUsername ?? user.username, externalId: user.scimExternalId, active: user.isActive };
  const assign = (path: string, value: unknown, remove = false) => {
    switch (path.toLowerCase()) {
      case 'active':
        if (remove || typeof value !== 'boolean') throw new ScimError(400, 'invalidValue', 'active must be a boolean');
        next.active = value; return;
      case 'username':
        if (remove) throw new ScimError(400, 'mutability', 'userName is required');
        next.userName = requiredText(value, 'userName'); return;
      case 'displayname': case 'name.formatted':
        next.displayName = remove ? next.userName : requiredText(value, 'displayName'); return;
      case 'externalid': next.externalId = remove ? null : optionalText(value, 'externalId'); return;
      case 'emails':
        if (remove) next.email = null;
        else if (Array.isArray(value)) next.email = emailFrom(value);
        else if (typeof value === 'string') next.email = scimEmail(value);
        else if (isRecord(value) && typeof value.value === 'string') next.email = scimEmail(value.value);
        else throw new ScimError(400, 'invalidValue', 'emails must be an array of email values');
        return;
      default:
        if (/^emails\[(?:type eq "[^"]+"|primary eq true)\](?:\.value)?$/i.test(path)) {
          next.email = remove ? null : scimEmail(requiredText(value, 'email')); return;
        }
        throw unsupported(path);
    }
  };
  for (const operation of ops) {
    if (!operation.path && operation.op !== 'remove' && isRecord(operation.value)) {
      for (const [field, value] of Object.entries(operation.value)) {
        if (field === 'name' && isRecord(value) && Object.keys(value).every(key => key === 'formatted')) assign('name.formatted', value.formatted);
        else assign(field, value);
      }
    } else if (operation.path) assign(operation.path, operation.value, operation.op === 'remove');
    else throw unsupported();
  }
  return next;
}

interface GroupInput { displayName: string; externalId: string | null; members: string[]; }

function readGroup(body: Record<string, unknown>): GroupInput {
  const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : '';
  if (!displayName) throw new ScimError(400, 'invalidValue', 'displayName is required');
  return { displayName: displayName.slice(0, 200), externalId: typeof body.externalId === 'string' && body.externalId.trim() ? body.externalId.trim() : null, members: body.members === undefined ? [] : memberIds(body.members) };
}

async function groupName(tx: Db, requested: string, exceptId?: string): Promise<string> {
  const name = requested.trim().slice(0, 200);
  if (!name) throw new ScimError(400, 'invalidValue', 'displayName is required');
  const existing = await tx.accessGroup.findUnique({ where: { name } });
  if (existing && existing.id !== exceptId) throw new ScimError(409, 'uniqueness', 'displayName is already in use');
  return name;
}

async function replaceMembers(tx: Db, groupId: string, memberResourceIds: string[]): Promise<void> {
  const ids = [...new Set(memberResourceIds)];
  const users = ids.length ? await tx.user.findMany({ where: { scimResourceId: { in: assertMemberIds(ids) }, ...managedUser } }) : [];
  if (users.length !== ids.length) throw new ScimError(400, 'invalidValue', 'One or more group members were not found');
  await tx.groupMember.updateMany({
    where: { accessGroupId: groupId, isActive: true, ...(users.length ? { userId: { notIn: users.map(user => user.id) } } : {}) },
    data: { isActive: false, removedAt: new Date() },
  });
  for (const user of users) await addMembers(tx, groupId, [user.scimResourceId]);
}

async function addMembers(tx: Db, groupId: string, memberResourceIds: string[]): Promise<void> {
  if (!memberResourceIds.length) return;
  const users = await tx.user.findMany({ where: { scimResourceId: { in: assertMemberIds(memberResourceIds) }, ...managedUser } });
  if (users.length !== new Set(memberResourceIds).size) throw new ScimError(400, 'invalidValue', 'One or more group members were not found');
  for (const user of users) {
    await tx.groupMember.upsert({
      where: { accessGroupId_userId: { accessGroupId: groupId, userId: user.id } },
      create: { accessGroupId: groupId, userId: user.id, isActive: true },
      update: { isActive: true, removedAt: null },
    });
  }
}

async function removeMembers(tx: Db, groupId: string, memberResourceIds: string[]): Promise<void> {
  if (!memberResourceIds.length) return;
  const users = await tx.user.findMany({ where: { scimResourceId: { in: assertMemberIds(memberResourceIds) }, ...managedUser }, select: { id: true } });
  await tx.groupMember.updateMany({ where: { accessGroupId: groupId, userId: { in: users.map(user => user.id) }, isActive: true }, data: { isActive: false, removedAt: new Date() } });
}

function assertMemberIds(ids: string[]): string[] {
  if (ids.some(id => !UUID.test(id))) throw new ScimError(400, 'invalidValue', 'One or more group members were not found');
  return ids;
}

function memberIds(value: unknown, path?: string): string[] {
  if (path) {
    const match = /^members\[value eq "([^"]+)"\]$/i.exec(path);
    if (!match) throw unsupported(path);
    return assertMemberIds([match[1]]);
  }
  if (!Array.isArray(value)) throw new ScimError(400, 'invalidValue', 'members must be an array');
  const ids = value.map(item => {
    if (!isRecord(item) || typeof item.value !== 'string') throw new ScimError(400, 'invalidValue', 'Each member needs a resource id value');
    return item.value;
  });
  return assertMemberIds([...new Set(ids)]);
}

interface Operation { op: string; path?: string; value?: unknown; }

function operations(body: Record<string, unknown>): Operation[] {
  const value = body.Operations ?? body.operations;
  if (!Array.isArray(value)) throw new ScimError(400, 'invalidSyntax', 'Operations are required');
  return value.map(item => {
    if (!isRecord(item) || typeof item.op !== 'string') throw new ScimError(400, 'invalidSyntax', 'Each operation needs an op');
    const op = item.op.toLowerCase();
    if (!['add', 'replace', 'remove'].includes(op)) throw new ScimError(400, 'invalidSyntax', 'Unsupported PATCH operation');
    return { op, path: typeof item.path === 'string' ? item.path : undefined, value: item.value };
  });
}

function userWhere(filter: { field: string; value: string } | null): Prisma.UserWhereInput {
  if (!filter) return managedUser;
  if (filter.field === 'username') return { ...managedUser, scimUsername: { equals: filter.value, mode: 'insensitive' } };
  if (filter.field === 'externalid') return { ...managedUser, scimExternalId: filter.value };
  if (filter.field === 'displayname' || filter.field === 'name.formatted') return { ...managedUser, displayName: filter.value };
  if (filter.field === 'emails.value' || filter.field === 'emails') return { ...managedUser, email: filter.value.toLowerCase() };
  throw new ScimError(400, 'invalidFilter', `Unsupported filter attribute ${filter.field}`);
}

function groupWhere(filter: { field: string; value: string } | null): Prisma.AccessGroupWhereInput {
  if (!filter) return managedGroup;
  if (filter.field === 'displayname') return { ...managedGroup, name: filter.value };
  if (filter.field === 'externalid') return { ...managedGroup, scimExternalId: filter.value };
  throw new ScimError(400, 'invalidFilter', `Unsupported filter attribute ${filter.field}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
