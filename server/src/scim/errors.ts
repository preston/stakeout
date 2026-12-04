// Author: Preston Lee

import type { Response } from 'express';
import { Prisma } from '@prisma/client';

export class ScimError extends Error {
  readonly status: number;
  readonly scimType: string | undefined;
  constructor(status: number, scimType: string | undefined, message: string) {
    super(message);
    this.name = 'ScimError';
    this.status = status;
    this.scimType = scimType;
  }
}

export function sendScimError(response: Response, error: unknown): void {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
    sendScimError(response, new ScimError(409, 'uniqueness', 'A provisioning identifier is already in use'));
    return;
  }
  if (error instanceof ScimError) {
    response.status(error.status).type('application/scim+json').json({
      schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], status: String(error.status),
      ...(error.scimType ? { scimType: error.scimType } : {}), detail: error.message,
    });
    return;
  }
  console.error('SCIM request failed', error);
  response.status(500).type('application/scim+json').json({
    schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], status: '500', detail: 'Internal Server Error',
  });
}
