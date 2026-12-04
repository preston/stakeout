// Author: Preston Lee

import type { PrivilegeCode } from './privileges.js';

export interface RoleDto {
  id: string;
  name: string;
  description: string | null;
  privileges: PrivilegeCode[];
  createdAt: string;
  updatedAt: string;
}

export interface AccessGroupDto {
  id: string;
  name: string;
  description: string | null;
  scimManaged: boolean;
  isActive: boolean;
  memberCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface GroupMembershipDto {
  id: string;
  groupId: string;
  userId: string;
  username: string;
  displayName: string;
  isActive: boolean;
}

export interface RoleAssignmentDto {
  id: string;
  roleId: string;
  roleName: string;
  userId: string | null;
  username: string | null;
  groupId: string | null;
  groupName: string | null;
}
