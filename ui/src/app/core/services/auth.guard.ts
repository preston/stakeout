// Author: Preston Lee

import { inject } from '@angular/core';
import { Router, type CanActivateFn } from '@angular/router';
import type { PrivilegeCode } from '@stakeout/core';
import { AuthService } from './auth.service';

export const authenticatedGuard: CanActivateFn = async (_route, state) => {
  const auth = inject(AuthService);
  const router = inject(Router);
  await auth.restore();
  return auth.isAuthenticated() || router.createUrlTree(['/login'], { queryParams: { returnUrl: state.url } });
};

export function privilegeGuard(code: PrivilegeCode): CanActivateFn {
  return async (_route, state) => {
    const auth = inject(AuthService);
    const router = inject(Router);
    await auth.restore();
    if (!auth.isAuthenticated()) return router.createUrlTree(['/login'], { queryParams: { returnUrl: state.url } });
    return auth.can(code) || router.createUrlTree(['/']);
  };
}
