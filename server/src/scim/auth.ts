// Author: Preston Lee

import { createHash, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import { ScimError, sendScimError } from './errors.ts';

function sameToken(presented: string, expected: string): boolean {
  const left = createHash('sha256').update(presented).digest();
  const right = createHash('sha256').update(expected).digest();
  return timingSafeEqual(left, right);
}

export function scimBearer(tokens: readonly string[]): RequestHandler {
  return (request, response, next) => {
    try {
      if (!tokens.length) throw new ScimError(503, undefined, 'SCIM provisioning is not configured on this server');
      const match = /^Bearer\s+(\S+)\s*$/i.exec(request.get('authorization') ?? '');
      if (!match?.[1] || !tokens.some(token => sameToken(match[1], token))) {
        response.set('WWW-Authenticate', 'Bearer');
        throw new ScimError(401, undefined, match?.[1] ? 'Invalid bearer token' : 'Authorization Bearer token required');
      }
      next();
    } catch (error) { sendScimError(response, error); }
  };
}
