// Author: Preston Lee

import express, { type ErrorRequestHandler, type Request } from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { accountRouter, authentication, mutations, requirePrivilege } from './auth/routes.ts';
import { ssoRouter } from './auth/sso.ts';
import { alertDestinationRouter } from './alerts/routes.ts';
import { rbacRouter } from './authorization/routes.ts';
import { scimRouter } from './scim/router.ts';
import type { SmtpSettings, SsoSettings } from './config.ts';
import { STAKEOUT_PRIV_DASHBOARD_MANAGE } from '@stakeout/core';
import { Prisma, type PrismaClient, type Dashboard } from '@prisma/client';
import type { AlertKind, StatusDto } from '@stakeout/core';
import { ApiError, requestRecord, notFound, requireUuid } from './api/errors.ts';
import { dashboardAttributes, dashboardDto, serviceDto, SERVICE_IMAGE_OMIT, withDestinations } from './api/serialization.ts';
import { createScreenshotPreview, PREVIEW_FILENAME } from './screenshots.ts';
import { historyRouter, screenshotDemandRouter } from './history/routes.ts';
import { systemRouter } from './system/routes.ts';
import { assertReadable, lockDashboard, lockService, serviceInput, servicePage, dashboardSearchIds } from './dashboards/domain.ts';
import {createDashboard,changeDashboard,createService,changeService,timestamp} from './dashboards/operations.ts';
import { workerHealth } from './system/health.ts';

export interface AppConfig {
  production: boolean;
  corsOrigin: string;
  trustProxy: boolean | number | string;
  publicUrl?: string;
  smtp?: SmtpSettings | null;
  sso?: SsoSettings | null;
  scimBearerTokens?: string[];
  bootstrapAdministratorEmails?: string[];
}

export interface AppOptions {
  prisma: PrismaClient;
  config: AppConfig;
  enqueueDashboardChecks?: (dashboardId: string) => Promise<number>;
}

function parameter(request: Request, key: string): string {
  const value = request.params[key];
  return requireUuid(typeof value === 'string' ? value : '');
}

function query(request: Request, key: string): string | undefined {
  const value = request.query[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new ApiError(400, { message: `Invalid ${key} parameter.` });
  return value;
}


function localDatetime(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const shifted = new Date(date.getTime() + offset * 60_000).toISOString().slice(0, -1);
  const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, '0');
  const minutes = String(Math.abs(offset) % 60).padStart(2, '0');
  return `${shifted}${offset < 0 ? '-' : '+'}${hours}:${minutes}`;
}

export function createApp({ prisma, config, enqueueDashboardChecks = async () => 0 }: AppOptions) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.use(cors({ origin: config.corsOrigin.split(',').map(origin => origin.trim()), credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'], exposedHeaders: ['Location'] }));
  app.use((_request,response,next)=>{response.set('Cache-Control','no-store');next();});
  app.use(cookieParser());
  app.use(authentication(prisma, config));
  app.use(ssoRouter(prisma, { ...config, sso: config.sso ?? null, bootstrapAdministratorEmails: config.bootstrapAdministratorEmails ?? [] }));

  // Liveness and worker readiness are separate operational signals.
  app.get('/health/worker', async (_request, response) => {
    response.set('Cache-Control', 'no-store');
    try { const health = await workerHealth(prisma); response.status(health.status === 'ok' ? 200 : 503).json({ status: health.status }); }
    catch { response.status(503).json({ status: 'unhealthy' }); }
  });
  app.get('/health', async (_request, response) => {
    await prisma.$queryRaw`SELECT 1`;
    response.json({ status: 'ok' });
  });

  // Image reads always authorize before conditional responses or redirects.
  app.get('/dashboards/:dashboardId/services/:id/screenshots/v2/:hash/:variant', async (request, response) => {
    response.set('Cache-Control', 'no-store');
    const hash = request.params['hash'];
    const variant = request.params['variant'];
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash) ||
      (variant !== PREVIEW_FILENAME && variant !== 'original.png')) notFound();
    const serviceId = parameter(request, 'id');
    const dashboardId = parameter(request, 'dashboardId');
    const service = await prisma.service.findFirst({
      where: { id: serviceId, dashboardId: dashboardId },
      select: { httpScreenshotHash: true, failureScreenshotHash: true, alertIncidentId: true, failureScreenshotIncidentId: true,
        dashboard: { select: { isPublic: true } } },
    });
    if (!service?.dashboard) notFound();
    assertReadable(service.dashboard.isPublic, request.stakeoutSession);
    const failure = hash === service.failureScreenshotHash && service.alertIncidentId !== null && service.failureScreenshotIncidentId === service.alertIncidentId;
    const live = hash === service.httpScreenshotHash;
    if (!failure && !live) {
      if (service.httpScreenshotHash) {
        response.redirect(302, `/dashboards/${dashboardId}/services/${serviceId}/screenshots/v2/${service.httpScreenshotHash}/${variant}`);
        return;
      }
      notFound();
    }
    response.vary('Cookie');
    response.set({ 'Cache-Control': service.dashboard.isPublic ? 'public, no-cache, must-revalidate' : 'private, no-store',
      ETag: `"${hash}-${variant}"`, 'X-Content-Type-Options': 'nosniff' });
    response.type(variant === PREVIEW_FILENAME ? 'image/webp' : 'image/png');
    if (request.fresh) { response.status(304).end(); return; }
    if (request.method === 'HEAD') { response.end(); return; }
    // Recheck identity and the hash while loading the requested bytes, so a concurrent
    // capture cannot be served under a prior image's ETag.
    const imageRow = failure
      ? await prisma.service.findFirst({where:{id:serviceId,dashboardId,failureScreenshotHash:hash,failureScreenshotIncidentId:service.alertIncidentId},select:{failureScreenshot:true,failureScreenshotPreview:true}})
        .then(row=>row && {image:row.failureScreenshot,preview:row.failureScreenshotPreview})
      : await prisma.service.findFirst({where:{id:serviceId,dashboardId,httpScreenshotHash:hash},select:{httpScreenshot:true,httpScreenshotPreview:true}})
        .then(row=>row && {image:row.httpScreenshot,preview:row.httpScreenshotPreview});
    const stored = imageRow?.image;
    const storedPreview = imageRow?.preview;
    if (!stored) notFound();
    let image: Uint8Array = stored;
    if (variant === PREVIEW_FILENAME) {
      if (storedPreview) {
        image = storedPreview;
      } else {
        try { image = await createScreenshotPreview(image); }
        catch { notFound(); }
        // Keep legacy reads free of writes: changing xmin here would cancel a
        // worker's in-flight capture. The next worker check stores its preview.
      }
    }
    response.type(variant === PREVIEW_FILENAME ? 'image/webp' : 'image/png').send(Buffer.from(image));
  });

  app.use((request, response, next) => request.path.startsWith('/scim/') ? next() : express.json({ limit: '2mb' })(request, response, next));
  app.use((request, _response, next) => {
    if (!request.path.startsWith('/scim/') && ['POST', 'PUT', 'PATCH'].includes(request.method) && !request.is('application/json')) {
      throw new ApiError(415, { message: 'Use application/json.' });
    }
    next();
  });
  app.use('/scim/v2', scimRouter(prisma, config.scimBearerTokens ?? []));
  app.use(screenshotDemandRouter(prisma, config.corsOrigin));
  app.use(mutations(config));
  app.use((request, _response, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && request.path.startsWith('/dashboards')) {
      requirePrivilege(STAKEOUT_PRIV_DASHBOARD_MANAGE)(request, _response, next);
      return;
    }
    next();
  });
  app.use(accountRouter(prisma, config));
  app.use(alertDestinationRouter(prisma, config.smtp ?? null));
  app.use(rbacRouter(prisma));
  app.use(systemRouter(prisma));
  app.use(historyRouter(prisma));

  const status = async (_request: Request, response: express.Response) => {
    const [row] = await prisma.$queryRaw<{ datetime: Date }[]>`SELECT CURRENT_TIMESTAMP AS datetime`;
    const body: StatusDto = {
      message: 'This application server and underlying database connection appear to be healthy.',
      server: { datetime: localDatetime(new Date()) },
      database: { datetime: (row?.datetime ?? new Date()).toISOString().replace(/Z$/, '+00:00') },
    };
    response.json(body);
  };
  app.get('/status', status);

  const dashboardIndex = async (request: Request, response: express.Response) => {
    const text = query(request, 'text');
    const ids = text === undefined ? undefined : await dashboardSearchIds(prisma, text);
    const dashboards = await prisma.dashboard.findMany({
      where: { ...(request.stakeoutSession ? {} : { isPublic: true }), ...(ids === undefined ? {} : { id: { in: ids } }) },
      orderBy: { name: query(request, 'order') === 'desc' ? 'desc' : 'asc' },
    });
    response.json(dashboards.map(dashboard => dashboardDto(dashboard, request)));
  };
  app.get('/', dashboardIndex);
  app.get('/dashboards', dashboardIndex);
  app.get('/dashboards/:id', async (request, response) => {
    const dashboard = await prisma.dashboard.findUnique({ where: { id: parameter(request, 'id') } });
    if (!dashboard) notFound();
    assertReadable(dashboard.isPublic, request.stakeoutSession);
    response.json(request.stakeoutSession ? await withAlertDestinations(dashboard, request, true) : dashboardDto(dashboard, request));
  });
  app.post('/dashboards', async (request, response) => {
    const input = requestRecord(request.body);
    const dashboard = await createDashboard(prisma,input);
    response.location(`${request.protocol}://${request.host}/dashboards/${dashboard.id}`).status(201).json(await withAlertDestinations(dashboard, request, false));
  });
  const updateDashboard = async (request: Request, response: express.Response) => {
    const id = parameter(request, 'id');
    const input = requestRecord(request.body);
    const {dashboard,refreshChecks} = await changeDashboard(prisma,id,input);
    if (refreshChecks) await enqueueDashboardChecks(id);
    response.json(await withAlertDestinations(dashboard, request, false));
  };
  async function withAlertDestinations(dashboard: Dashboard, request: Request, located: boolean) {
    const links = await prisma.dashboardAlertDestination.findMany({ where: { dashboardId: dashboard.id }, select: { destination: {select:{id:true,name:true,kind:true,enabled:true}} }, orderBy: { destination: { name: 'asc' } } });
    const attributes = withDestinations(dashboardAttributes(dashboard), links.map(link => ({ id: link.destination.id, name: link.destination.name, kind: link.destination.kind as AlertKind, enabled: link.destination.enabled })));
    return located ? { ...dashboardDto(dashboard, request), ...attributes } : attributes;
  }
  app.put('/dashboards/:id', updateDashboard);
  app.patch('/dashboards/:id', updateDashboard);
  app.delete('/dashboards/:id', async (request, response) => {
    const id = parameter(request, 'id');
    await prisma.$transaction(async transaction => {
      await lockDashboard(transaction,id);
      await transaction.service.deleteMany({ where: { dashboardId: id } });
      await transaction.dashboard.delete({ where: { id } });
    });
    response.json(null);
  });

  async function dashboardFor(request: Request): Promise<Dashboard> {
    const dashboard = await prisma.dashboard.findUnique({ where: { id: parameter(request, 'dashboardId') } });
    if (!dashboard) notFound();
    if (request.method === 'GET') assertReadable(dashboard.isPublic, request.stakeoutSession);
    return dashboard;
  }

  async function serviceFor(request: Request, dashboardId: string) {
    const service = await prisma.service.findFirst({ where: { id: parameter(request, 'id'), dashboardId: dashboardId }, omit: SERVICE_IMAGE_OMIT });
    if (!service) notFound();
    return service;
  }

  app.get('/dashboards/:dashboardId/services', async (request, response) => {
    const dashboard = await dashboardFor(request);
    const text = query(request, 'text');
    const selectedIds = query(request, 'ids')?.split(',').filter(Boolean).map(requireUuid);
    if (selectedIds && selectedIds.length > 100) throw new ApiError(400, { message: 'Select at most 100 services.' });
    const positive = (key: string, fallback: number, max: number) => {
      const value = query(request, key);
      if (value === undefined) return fallback;
      if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > max) throw new ApiError(400, { message: `Invalid ${key}.` });
      return Number(value);
    };
    const page = positive('page', 1, 1_000_000), limit = positive('limit', 100, 100);
    const sort = query(request, 'sort');
    const field = sort === 'created_at' ? 'createdAt' : sort === 'updated_at' ? 'updatedAt' : 'name';
    const order=query(request,'order')==='desc'?'desc':'asc';
    const selected=await servicePage(prisma,dashboard.id,{text,ids:selectedIds,field,order,page,limit});
    const services=await prisma.service.findMany({where:{dashboardId:dashboard.id,id:{in:selected.ids}},omit:SERVICE_IMAGE_OMIT,
    });
    const positions=new Map(selected.ids.map((id,index)=>[id,index]));
    services.sort((a,b)=>positions.get(a.id)!-positions.get(b.id)!);
    const total=selected.total;
    response.set('Cache-Control', 'no-store').json({ services: services.map(service => serviceDto(service, request)),
      pagination: { page, limit, total, total_pages: Math.ceil(total / limit) } });
  });
  app.get('/dashboards/:dashboardId/services/:id', async (request, response) => {
    const dashboard = await dashboardFor(request);
    response.json(serviceDto(await serviceFor(request, dashboard.id), request));
  });
  app.post('/dashboards/:dashboardId/services', async (request, response) => {
    const dashboard = await dashboardFor(request);
    const input = serviceInput(requestRecord(request.body));
    const service = await createService(prisma,dashboard.id,input);
    response.location(`${request.protocol}://${request.host}/dashboards/${dashboard.id}/services/${service.id}`).status(201).json(serviceDto(service, request));
  });
  const updateService = async (request: Request, response: express.Response) => {
    const dashboard = await dashboardFor(request);
    const serviceId = parameter(request,'id');
    const attributesInput = requestRecord(request.body);
    const service = await changeService(prisma,dashboard.id,serviceId,attributesInput);
    response.location(`${request.protocol}://${request.host}/dashboards/${dashboard.id}/services/${service.id}`).json(serviceDto(service, request));
  };
  app.put('/dashboards/:dashboardId/services/:id', updateService);
  app.patch('/dashboards/:dashboardId/services/:id', updateService);
  app.delete('/dashboards/:dashboardId/services/:id', async (request, response) => {
    const dashboard = await dashboardFor(request);
    const service = await serviceFor(request, dashboard.id);
    await prisma.$transaction(async transaction => {
      const currentDashboard = await lockDashboard(transaction,dashboard.id);
      await lockService(transaction,service.id,dashboard.id);
      await transaction.service.delete({ where: { id: service.id } });
      await transaction.dashboard.update({ where: { id: dashboard.id }, data: { updatedAt: timestamp(currentDashboard.updatedAt) } });
    });
    response.status(204).end();
  });

  app.use((_request, response) => response.status(404).json({ message: 'Record not found.' }));
  const handleError: ErrorRequestHandler = (error: unknown, _request, response, _next) => {
    if (response.headersSent) { response.destroy(error instanceof Error ? error : undefined); return; }
    if (error instanceof ApiError) { response.status(error.status).json(error.body); return; }
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      if (error.code === 'P2002') { response.status(422).json({ [error.meta?.modelName === 'User' ? 'username' : 'name']: ['has already been taken'] }); return; }
      if (error.code === 'P2025' || error.code === 'P2003') { response.status(404).json({ message: 'Record not found.' }); return; }
    }
    if (error instanceof SyntaxError && 'body' in error) { response.status(400).json({ message: 'Invalid JSON request.' }); return; }
    if (typeof error === 'object' && error !== null && 'status' in error && error.status === 413) {
      response.status(413).json({ message: 'Request body is too large.' }); return;
    }
    console.error('HTTP request failed', error);
    response.status(500).json({ message: 'Internal server error.' });
  };
  app.use(handleError);
  return app;
}
