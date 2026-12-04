// Author: Preston Lee

import express, { Router, type Request, type Response, type NextFunction } from 'express';
import type { PrismaClient } from '@prisma/client';
import { scimBearer } from './auth.ts';
import * as directory from './directory.ts';
import { ScimError, sendScimError } from './errors.ts';

const USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User';
const GROUP_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:Group';

function guard(fn: (request: Request, response: Response) => Promise<void>) {
  return (request: Request, response: Response, next: NextFunction) => { fn(request, response).catch(error => { sendScimError(response, error); next; }); };
}

function base(request: Request): string {
  const proto = (request.get('x-forwarded-proto') ?? request.protocol).split(',')[0]!.trim();
  const host = (request.get('x-forwarded-host') ?? request.get('host') ?? 'localhost').split(',')[0]!.trim();
  return `${proto}://${host}/scim/v2`;
}

function filter(request: Request): string | undefined {
  const value = request.query.filter;
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value;
  throw new ScimError(400, 'invalidFilter', 'filter must be a string');
}

function body(request: Request): Record<string, unknown> {
  if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) throw new ScimError(400, 'invalidSyntax', 'JSON object body required');
  return request.body as Record<string, unknown>;
}

export function scimRouter(prisma: PrismaClient, tokens: readonly string[]) {
  const router = Router();
  router.use((_request, response, next) => { response.type('application/scim+json'); next(); });
  router.use(scimBearer(tokens));
  router.use(express.json({ limit: '32mb', type: ['application/json', 'application/scim+json'] }));
  router.get('/ServiceProviderConfig', (_request, response) => response.json({
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
    patch: { supported: true }, bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: 200 }, changePassword: { supported: false }, sort: { supported: false }, etag: { supported: false },
    authenticationSchemes: [{ type: 'oauthbearertoken', name: 'OAuth Bearer Token', description: 'Bearer token supplied by the SCIM client' }],
  }));
  router.get('/ResourceTypes', (_request, response) => response.json({ schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'], totalResults: 2, Resources: resourceTypes() }));
  router.get('/Schemas', (_request, response) => response.json({ schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'], totalResults: 2, Resources: schemas() }));
  router.get('/Users', guard(async (request, response) => { response.json(await directory.listUsers(prisma, filter(request), base(request), directory.pageOf(request.query))); }));
  router.get('/Users/:id', guard(async (request, response) => { response.json(await directory.getUser(prisma, String(request.params.id), base(request))); }));
  router.post('/Users', guard(async (request, response) => {
    const created = await directory.createUser(prisma, body(request), base(request));
    response.location(created.body.meta.location).status(created.status).json(created.body);
  }));
  router.put('/Users/:id', guard(async (request, response) => { response.json(await directory.replaceUser(prisma, String(request.params.id), body(request), base(request))); }));
  router.patch('/Users/:id', guard(async (request, response) => { response.json(await directory.patchUser(prisma, String(request.params.id), body(request), base(request))); }));
  router.delete('/Users/:id', guard(async (request, response) => { await directory.deleteUser(prisma, String(request.params.id)); response.status(204).end(); }));
  router.get('/Groups', guard(async (request, response) => { response.json(await directory.listGroups(prisma, filter(request), base(request), directory.pageOf(request.query))); }));
  router.get('/Groups/:id', guard(async (request, response) => { response.json(await directory.getGroup(prisma, String(request.params.id), base(request))); }));
  router.post('/Groups', guard(async (request, response) => {
    const created = await directory.createGroup(prisma, body(request), base(request));
    response.location(created.body.meta.location).status(created.status).json(created.body);
  }));
  router.put('/Groups/:id', guard(async (request, response) => { response.json(await directory.replaceGroup(prisma, String(request.params.id), body(request), base(request))); }));
  router.patch('/Groups/:id', guard(async (request, response) => { response.json(await directory.patchGroup(prisma, String(request.params.id), body(request), base(request))); }));
  router.delete('/Groups/:id', guard(async (request, response) => { await directory.deleteGroup(prisma, String(request.params.id)); response.status(204).end(); }));
  router.use((_request, _response, next) => next(new ScimError(404, undefined, 'Not found')));
  router.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => sendScimError(response, error));
  return router;
}

function resourceTypes() {
  return [
    { schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'], id: 'User', name: 'User', endpoint: '/Users', schema: USER_SCHEMA },
    { schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'], id: 'Group', name: 'Group', endpoint: '/Groups', schema: GROUP_SCHEMA },
  ];
}

function schemas() {
  return [
    { id: USER_SCHEMA, name: 'User', description: 'User Account', attributes: [] },
    { id: GROUP_SCHEMA, name: 'Group', description: 'Group', attributes: [] },
  ];
}
