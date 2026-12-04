// Author: Preston Lee

import type { Prisma } from '@prisma/client';
import { ApiError } from '../api/errors.ts';

const USERNAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function usernameFromLabel(label: string): string {
  const cleaned = label.toLowerCase().replace(/[^a-z0-9._-]/g, '').replace(/^[._-]+/, '').slice(0, 64);
  if (USERNAME.test(cleaned)) return cleaned;
  const prefixed = `user${cleaned}`.replace(/[^a-z0-9._-]/g, '').slice(0, 64);
  return USERNAME.test(prefixed) ? prefixed : 'user';
}

/** Login handle for an email or other label. Emails contribute only their local-part. */
export function usernameFromIdentity(value: string): string {
  const at = value.lastIndexOf('@');
  return usernameFromLabel(at >= 0 ? value.slice(0, at) : value);
}

export async function uniqueUsername(tx: Prisma.TransactionClient, base: string, exceptUserId?: string): Promise<string> {
  let candidate = usernameFromLabel(base);
  for (let attempt = 0; attempt < 1000; attempt++) {
    const existing = await tx.user.findUnique({ where: { username: candidate } });
    if (!existing || existing.id === exceptUserId) return candidate;
    const suffix = String(attempt + 1);
    candidate = usernameFromLabel(`${base.slice(0, Math.max(1, 64 - suffix.length))}${suffix}`);
  }
  throw new ApiError(422, { username: ['Could not allocate a unique username.'] });
}

export function normalizeEmail(value: unknown): string | null {
  if (value === undefined) return null;
  if (value === null || value === '') return null;
  if (typeof value !== 'string') throw new ApiError(422, { email: ['Enter a valid email address.'] });
  const email = value.trim().toLowerCase();
  if (!email) return null;
  if (email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(email)) throw new ApiError(422, { email: ['Enter a valid email address.'] });
  return email;
}
