// Author: Preston Lee

import type { Prisma, PrismaClient } from '@prisma/client';
import { ApiError } from '../api/errors.ts';

type Db = PrismaClient | Prisma.TransactionClient;

export interface ManagerExclusions {
  ignoreUserId?: string;
  ignoreRoleId?: string;
  ignoreAssignmentId?: string;
  ignoreGroupId?: string;
  ignoreMembershipId?: string;
}

/** Active users who still have system management after the optional exclusions. */
export async function countSystemManagers(db: Db, options: ManagerExclusions = {}): Promise<number> {
  const ignoreUser = options.ignoreUserId ?? null;
  const ignoreRole = options.ignoreRoleId ?? null;
  const ignoreAssignment = options.ignoreAssignmentId ?? null;
  const ignoreGroup = options.ignoreGroupId ?? null;
  const ignoreMembership = options.ignoreMembershipId ?? null;
  const rows = await db.$queryRaw<{ count: number }[]>`
    SELECT COUNT(*)::int AS count FROM "User" u
    WHERE u."isActive" = true AND u."scimDeletedAt" IS NULL
      AND (${ignoreUser}::uuid IS NULL OR u.id <> ${ignoreUser}::uuid)
      AND (
        EXISTS (
          SELECT 1 FROM "RoleAssignment" ra
          JOIN "Role" r ON r.id = ra."roleId"
          WHERE ra."assignedUserId" = u.id
            AND r."permissionSystemManage" = true
            AND (${ignoreRole}::uuid IS NULL OR r.id <> ${ignoreRole}::uuid)
            AND (${ignoreAssignment}::uuid IS NULL OR ra.id <> ${ignoreAssignment}::uuid)
        )
        OR EXISTS (
          SELECT 1 FROM "GroupMember" gm
          JOIN "AccessGroup" g ON g.id = gm."accessGroupId"
          JOIN "RoleAssignment" ra ON ra."assignedGroupId" = g.id
          JOIN "Role" r ON r.id = ra."roleId"
          WHERE gm."userId" = u.id AND gm."isActive" = true AND gm."removedAt" IS NULL
            AND g."isActive" = true AND g."scimDeletedAt" IS NULL
            AND r."permissionSystemManage" = true
            AND (${ignoreRole}::uuid IS NULL OR r.id <> ${ignoreRole}::uuid)
            AND (${ignoreAssignment}::uuid IS NULL OR ra.id <> ${ignoreAssignment}::uuid)
            AND (${ignoreGroup}::uuid IS NULL OR g.id <> ${ignoreGroup}::uuid)
            AND (${ignoreMembership}::uuid IS NULL OR gm.id <> ${ignoreMembership}::uuid)
        )
      )`;
  return rows[0]?.count ?? 0;
}

export async function assertRetainsSystemManager(db: Db, options: ManagerExclusions = {}): Promise<void> {
  if (await countSystemManagers(db, options) < 1) {
    throw new ApiError(422, { message: 'The last administrator cannot be removed.' });
  }
}
