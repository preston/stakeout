import type { AuthenticationConfig } from './routes.ts';

export function cookieOptions(config: AuthenticationConfig) {
  return { httpOnly: true, secure: config.production, sameSite: config.production ? 'none' as const : 'lax' as const, path: '/' };
}
