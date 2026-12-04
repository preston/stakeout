// Author: Preston Lee

import type { Prisma, PrismaClient } from '@prisma/client';

type Db = PrismaClient | Prisma.TransactionClient;

export const BUILTIN_ROLE_IDS = {
  Administrator: '00000000-0000-4000-8000-000000000001',
  Operator: '00000000-0000-4000-8000-000000000002',
  Viewer: '00000000-0000-4000-8000-000000000003',
} as const;
export const ADMINISTRATORS_GROUP_ID = '00000000-0000-4000-8000-000000000010';

export async function assignRole(db: Db, userId: string, roleName: keyof typeof BUILTIN_ROLE_IDS): Promise<void> {
  const role = await db.role.findUnique({ where: { id: BUILTIN_ROLE_IDS[roleName] } });
  if (!role) throw new Error(`Built-in role ${roleName} is missing. Restore the seeded role before continuing.`);
  const existing = await db.roleAssignment.findFirst({ where: { roleId: role.id, assignedUserId: userId } });
  if (!existing) await db.roleAssignment.create({ data: { roleId: role.id, assignedUserId: userId } });
}

export async function ensureAdministratorsMembership(db: Db, userId: string): Promise<void> {
  const group = await db.accessGroup.findUnique({ where: { id: ADMINISTRATORS_GROUP_ID } });
  if (!group) return;
  await db.groupMember.upsert({
    where: { accessGroupId_userId: { accessGroupId: group.id, userId } },
    create: { accessGroupId: group.id, userId, isActive: true },
    update: { isActive: true, removedAt: null },
  });
}
