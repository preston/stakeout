// Author: Preston Lee

import { Router } from 'express';
import type { PrismaClient } from '@prisma/client';
import type { AccessGroupDto, GroupMembershipDto, RoleAssignmentDto, RoleDto } from '@stakeout/core';
import { STAKEOUT_PRIV_SYSTEM_MANAGE } from '@stakeout/core';
import { ApiError, notFound, requireUuid } from '../api/errors.ts';
import { privilegeColumns, storedPrivileges } from '../authorization/access.ts';
import { assertRetainsSystemManager } from '../authorization/managers.ts';
import { displayName, record, usersTransaction } from '../auth/accounts.ts';
import { privilegeList, requirePrivilege } from '../auth/routes.ts';
import { BUILTIN_ROLE_IDS } from './assign.ts';

export function rbacRouter(prisma: PrismaClient) {
  const router = Router();
  router.use('/rbac', requirePrivilege(STAKEOUT_PRIV_SYSTEM_MANAGE), (_request, response, next) => {
    response.set('Cache-Control', 'no-store'); next();
  });

  router.get('/rbac/roles', async (_request, response) => {
    const roles = await prisma.role.findMany({ orderBy: { name: 'asc' } });
    response.json(roles.map(roleDto));
  });
  router.post('/rbac/roles', async (request, response) => {
    const input = record(request.body);
    const role = await prisma.role.create({ data: { ...named(input), ...privilegeColumns(privilegeList(input.privileges ?? [])) } });
    response.location(`/rbac/roles/${role.id}`).status(201).json(roleDto(role));
  });
  router.patch('/rbac/roles/:id', async (request, response) => {
    const id = requireUuid(String(request.params.id));
    const input = record(request.body);
    const role = await usersTransaction(prisma, async tx => {
      const current = await tx.role.findUnique({ where: { id } });
      if (!current) notFound();
      const privileges = input.privileges === undefined ? undefined : privilegeColumns(privilegeList(input.privileges));
      if (current.permissionSystemManage && privileges && !privileges.permissionSystemManage) await assertRetainsSystemManager(tx, { ignoreRoleId: id });
      return tx.role.update({ where: { id }, data: { ...roleFields(input, true), ...privileges } });
    });
    response.json(roleDto(role));
  });
  router.delete('/rbac/roles/:id', async (request, response) => {
    const id = requireUuid(String(request.params.id));
    if ((Object.values(BUILTIN_ROLE_IDS) as string[]).includes(id)) throw new ApiError(422, { message: 'Built-in roles cannot be deleted. Their names and privileges can be edited.' });
    await usersTransaction(prisma, async tx => {
      const role = await tx.role.findUnique({ where: { id } });
      if (!role) notFound();
      if (role.permissionSystemManage) await assertRetainsSystemManager(tx, { ignoreRoleId: id });
      await tx.role.delete({ where: { id } });
    });
    response.status(204).end();
  });

  router.get('/rbac/groups', async (_request, response) => {
    const groups = await prisma.accessGroup.findMany({ where: { scimDeletedAt: null }, orderBy: { name: 'asc' }, include: { _count: { select: { members: { where: { isActive: true } } } } } });
    response.json(groups.map(group => groupDto(group, group._count.members)));
  });
  router.post('/rbac/groups', async (request, response) => {
    const input = record(request.body);
    const group = await prisma.accessGroup.create({ data: named(input) });
    response.location(`/rbac/groups/${group.id}`).status(201).json(groupDto(group, 0));
  });
  router.patch('/rbac/groups/:id', async (request, response) => {
    const id = requireUuid(String(request.params.id));
    const group = await usersTransaction(prisma, async tx => {
      const current = await tx.accessGroup.findUnique({ where: { id } });
      if (!current) notFound();
      if (current.scimManaged) throw new ApiError(409, { message: 'This group is managed by SCIM.' });
      return tx.accessGroup.update({ where: { id }, data: roleFields(record(request.body), true) });
    });
    const memberCount = await prisma.groupMember.count({ where: { accessGroupId: group.id, isActive: true } });
    response.json(groupDto(group, memberCount));
  });
  router.delete('/rbac/groups/:id', async (request, response) => {
    const id = requireUuid(String(request.params.id));
    await usersTransaction(prisma, async tx => {
      const group = await tx.accessGroup.findUnique({ where: { id } });
      if (!group) notFound();
      if (group.scimManaged) throw new ApiError(409, { message: 'This group is managed by SCIM.' });
      await assertRetainsSystemManager(tx, { ignoreGroupId: id });
      await tx.accessGroup.delete({ where: { id } });
    });
    response.status(204).end();
  });

  router.get('/rbac/memberships', async (request, response) => {
    const groupId = request.query.groupId === undefined ? undefined : requireUuid(String(request.query.groupId));
    const memberships = await prisma.groupMember.findMany({
      where: { ...(groupId ? { accessGroupId: groupId } : {}), isActive: true },
      include: { user: true }, orderBy: { user: { username: 'asc' } },
    });
    response.json(memberships.map(membershipDto));
  });
  router.post('/rbac/memberships', async (request, response) => {
    const input = record(request.body);
    const groupId = requireUuid(String(input.groupId ?? ''));
    const userId = requireUuid(String(input.userId ?? ''));
    const membership = await usersTransaction(prisma, async tx => {
      const group = await tx.accessGroup.findUnique({ where: { id: groupId } });
      if (!group) notFound();
      if (group.scimManaged) throw new ApiError(403, { message: 'SCIM group membership is managed by the identity provider.' });
      if (!await tx.user.findUnique({ where: { id: userId } })) notFound();
      return tx.groupMember.upsert({
        where: { accessGroupId_userId: { accessGroupId: groupId, userId } },
        create: { accessGroupId: groupId, userId, isActive: true },
        update: { isActive: true, removedAt: null },
        include: { user: true },
      });
    });
    response.status(201).json(membershipDto(membership));
  });
  router.delete('/rbac/memberships/:id', async (request, response) => {
    const id = requireUuid(String(request.params.id));
    await usersTransaction(prisma, async tx => {
      const membership = await tx.groupMember.findUnique({ where: { id }, include: { accessGroup: true } });
      if (!membership) notFound();
      if (membership.accessGroup.scimManaged) throw new ApiError(403, { message: 'SCIM group membership is managed by the identity provider.' });
      await assertRetainsSystemManager(tx, { ignoreMembershipId: id });
      await tx.groupMember.update({ where: { id }, data: { isActive: false, removedAt: new Date() } });
    });
    response.status(204).end();
  });

  router.get('/rbac/assignments', async (_request, response) => {
    const assignments = await prisma.roleAssignment.findMany({
      include: { role: true, assignedUser: true, assignedGroup: true },
      orderBy: { role: { name: 'asc' } },
    });
    response.json(assignments.map(assignmentDto));
  });
  router.post('/rbac/assignments', async (request, response) => {
    const input = record(request.body);
    const roleId = requireUuid(String(input.roleId ?? ''));
    const userId = input.userId == null || input.userId === '' ? null : requireUuid(String(input.userId));
    const groupId = input.groupId == null || input.groupId === '' ? null : requireUuid(String(input.groupId));
    if (Boolean(userId) === Boolean(groupId)) throw new ApiError(422, { message: 'Assign a role to a user or a group, not both.' });
    const assignment = await usersTransaction(prisma, async tx => {
      const role = await tx.role.findUnique({ where: { id: roleId }, select: { name: true } });
      if (!role) notFound();
      const assignedUser = userId ? await tx.user.findUnique({ where: { id: userId }, select: { username: true } }) : null;
      if (userId && !assignedUser) notFound();
      const assignedGroup = groupId ? await tx.accessGroup.findUnique({ where: { id: groupId }, select: { name: true } }) : null;
      if (groupId && !assignedGroup) notFound();
      const existing = await tx.roleAssignment.findFirst({ where: { roleId, assignedUserId: userId, assignedGroupId: groupId } });
      const saved = existing ?? await tx.roleAssignment.create({ data: { roleId, assignedUserId: userId, assignedGroupId: groupId } });
      // Prisma loads sibling includes concurrently. Reuse the validated metadata
      // to keep this transaction on one sequential PostgreSQL connection.
      return { loaded: { ...saved, role, assignedUser, assignedGroup }, created: !existing };
    });
    response.status(assignment.created ? 201 : 200).json(assignmentDto(assignment.loaded));
  });
  router.delete('/rbac/assignments/:id', async (request, response) => {
    const id = requireUuid(String(request.params.id));
    await usersTransaction(prisma, async tx => {
      const assignment = await tx.roleAssignment.findUnique({ where: { id }, include: { role: true } });
      if (!assignment) notFound();
      if (assignment.role.permissionSystemManage) await assertRetainsSystemManager(tx, { ignoreAssignmentId: id });
      await tx.roleAssignment.delete({ where: { id } });
    });
    response.status(204).end();
  });
  return router;
}

function named(input: Record<string, unknown>): { name: string; description?: string | null } {
  return { name: label(input.name, 'name'), ...described(input) };
}

function roleFields(input: Record<string, unknown>, partial = false): { name?: string; description?: string | null } {
  const data: { name?: string; description?: string | null } = {};
  if (!partial || input.name !== undefined) data.name = label(input.name, 'name');
  return { ...data, ...described(input) };
}

function described(input: Record<string, unknown>): { description?: string | null } {
  if (input.description === undefined) return {};
  return { description: input.description === null || input.description === '' ? null : label(input.description, 'description') };
}

function label(value: unknown, field: string): string {
  const name = displayName(value);
  if (name.length > 200) throw new ApiError(422, { [field]: ['Enter a name of up to 200 characters.'] });
  return name;
}

function roleDto(role: { id: string; name: string; description: string | null; permissionSystemManage: boolean; permissionProfileManage: boolean; permissionDashboardManage: boolean; createdAt: Date; updatedAt: Date }): RoleDto {
  return { id: role.id, name: role.name, description: role.description, privileges: storedPrivileges(role),
    createdAt: role.createdAt.toISOString(), updatedAt: role.updatedAt.toISOString() };
}

function groupDto(group: { id: string; name: string; description: string | null; scimManaged: boolean; isActive: boolean; createdAt: Date; updatedAt: Date }, memberCount: number): AccessGroupDto {
  return { id: group.id, name: group.name, description: group.description, scimManaged: group.scimManaged, isActive: group.isActive,
    memberCount, createdAt: group.createdAt.toISOString(), updatedAt: group.updatedAt.toISOString() };
}

function membershipDto(membership: { id: string; accessGroupId: string; userId: string; isActive: boolean; user: { username: string; displayName: string } }): GroupMembershipDto {
  return { id: membership.id, groupId: membership.accessGroupId, userId: membership.userId, username: membership.user.username,
    displayName: membership.user.displayName, isActive: membership.isActive };
}

function assignmentDto(assignment: { id: string; roleId: string; role: { name: string }; assignedUserId: string | null; assignedUser: { username: string } | null; assignedGroupId: string | null; assignedGroup: { name: string } | null }): RoleAssignmentDto {
  return { id: assignment.id, roleId: assignment.roleId, roleName: assignment.role.name, userId: assignment.assignedUserId,
    username: assignment.assignedUser?.username ?? null, groupId: assignment.assignedGroupId, groupName: assignment.assignedGroup?.name ?? null };
}
