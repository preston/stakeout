// Author: Preston Lee

/** Stable privilege codes shared by the API and the Angular UI. */
export const STAKEOUT_PRIV_SYSTEM_MANAGE = 'stakeout.system.manage';
export const STAKEOUT_PRIV_PROFILE_MANAGE = 'stakeout.profile.manage';
export const STAKEOUT_PRIV_DASHBOARD_MANAGE = 'stakeout.dashboard.manage';

export const STAKEOUT_PRIVILEGE_CODES = [
  STAKEOUT_PRIV_SYSTEM_MANAGE,
  STAKEOUT_PRIV_PROFILE_MANAGE,
  STAKEOUT_PRIV_DASHBOARD_MANAGE,
] as const;

export type PrivilegeCode = (typeof STAKEOUT_PRIVILEGE_CODES)[number];

/** Effective privileges for the signed-in user. `system.manage` is already expanded. */
export type Permissions = Record<PrivilegeCode, boolean>;

export function emptyPermissions(): Permissions {
  return {
    [STAKEOUT_PRIV_SYSTEM_MANAGE]: false,
    [STAKEOUT_PRIV_PROFILE_MANAGE]: false,
    [STAKEOUT_PRIV_DASHBOARD_MANAGE]: false,
  };
}

export function grantedPermissions(codes: readonly PrivilegeCode[] = STAKEOUT_PRIVILEGE_CODES): Permissions {
  const permissions = emptyPermissions();
  for (const code of codes) permissions[code] = true;
  return permissions;
}

export function privilegeCodesFrom(permissions: Permissions): PrivilegeCode[] {
  return STAKEOUT_PRIVILEGE_CODES.filter(code => permissions[code]);
}

export function isPrivilegeCode(value: unknown): value is PrivilegeCode {
  return typeof value === 'string' && (STAKEOUT_PRIVILEGE_CODES as readonly string[]).includes(value);
}
