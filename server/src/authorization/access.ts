// Author: Preston Lee

import type { Prisma, PrismaClient, Role } from '@prisma/client';
import {
  STAKEOUT_PRIVILEGE_CODES,
  STAKEOUT_PRIV_DASHBOARD_MANAGE,
  STAKEOUT_PRIV_PROFILE_MANAGE,
  STAKEOUT_PRIV_SYSTEM_MANAGE,
  emptyPermissions,
  privilegeCodesFrom,
  type Permissions,
  type PrivilegeCode,
} from '@stakeout/core';

type Db = PrismaClient | Prisma.TransactionClient;

export interface Access {
  permissions: Permissions;
  privilegeCodes: PrivilegeCode[];
}

export async function loadEffectiveRoles(db: Db, userId: string): Promise<Role[]> {
  // This interface also accepts a transaction, which has one PostgreSQL client.
  const direct = await db.roleAssignment.findMany({ where: { assignedUserId: userId }, include: { role: true } });
  const memberships = await db.groupMember.findMany({
      where: {
        userId, isActive: true, removedAt: null,
        accessGroup: { isActive: true, scimDeletedAt: null },
      },
      include: { accessGroup: { include: { assignments: { include: { role: true } } } } },
    });
  const roles = [
    ...direct.map(assignment => assignment.role),
    ...memberships.flatMap(membership => membership.accessGroup.assignments.map(assignment => assignment.role)),
  ];
  return [...new Map(roles.map(role => [role.id, role])).values()];
}

/** Stored privilege columns, without expanding system management. */
export function storedPrivileges(role: Pick<Role, 'permissionSystemManage' | 'permissionProfileManage' | 'permissionDashboardManage'>): PrivilegeCode[] {
  const codes: PrivilegeCode[] = [];
  if (role.permissionSystemManage) codes.push(STAKEOUT_PRIV_SYSTEM_MANAGE);
  if (role.permissionProfileManage) codes.push(STAKEOUT_PRIV_PROFILE_MANAGE);
  if (role.permissionDashboardManage) codes.push(STAKEOUT_PRIV_DASHBOARD_MANAGE);
  return codes;
}

export function privilegeColumns(codes: readonly PrivilegeCode[]): Pick<Role, 'permissionSystemManage' | 'permissionProfileManage' | 'permissionDashboardManage'> {
  const selected = new Set(codes);
  return {
    permissionSystemManage: selected.has(STAKEOUT_PRIV_SYSTEM_MANAGE),
    permissionProfileManage: selected.has(STAKEOUT_PRIV_PROFILE_MANAGE),
    permissionDashboardManage: selected.has(STAKEOUT_PRIV_DASHBOARD_MANAGE),
  };
}

export function mergePermissions(roles: readonly Pick<Role, 'permissionSystemManage' | 'permissionProfileManage' | 'permissionDashboardManage'>[]): Access {
  if (roles.some(role => role.permissionSystemManage)) {
    const permissions = emptyPermissions();
    for (const code of STAKEOUT_PRIVILEGE_CODES) permissions[code] = true;
    return { permissions, privilegeCodes: [...STAKEOUT_PRIVILEGE_CODES] };
  }
  const permissions = emptyPermissions();
  for (const role of roles) {
    if (role.permissionProfileManage) permissions[STAKEOUT_PRIV_PROFILE_MANAGE] = true;
    if (role.permissionDashboardManage) permissions[STAKEOUT_PRIV_DASHBOARD_MANAGE] = true;
  }
  return { permissions, privilegeCodes: privilegeCodesFrom(permissions) };
}

export async function accessFor(db: Db, userId: string): Promise<Access> {
  return mergePermissions(await loadEffectiveRoles(db, userId));
}
