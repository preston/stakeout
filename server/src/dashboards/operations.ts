import {Prisma,type PrismaClient,type Dashboard} from '@prisma/client';
import {ApiError,nullableString,validatePresence} from '../api/errors.ts';
import {SERVICE_IMAGE_OMIT} from '../api/serialization.ts';
import {prismaHistoryDatabase,reconcileServiceHistory} from '../history/recording.ts';
import {monitoringInput,alertPolicyInput,destinationIds,lockDashboard,lockService,serviceInput,type WritableService} from './domain.ts';

export function timestamp(previous?: Date): Date {
  return new Date(Math.max(Date.now(), (previous?.getTime() ?? 0) + 1));
}

async function replaceDestinationLinks(transaction: Prisma.TransactionClient, dashboardId: string, ids: string[] | undefined): Promise<void> {
  if (!ids) return;
  const found = await transaction.alertDestination.count({ where: { id: { in: ids } } });
  if (found !== ids.length) throw new ApiError(422, { alert_destination_ids: ['contains an unknown destination'] });
  await transaction.dashboardAlertDestination.deleteMany({ where: { dashboardId } });
  if (ids.length) await transaction.dashboardAlertDestination.createMany({ data: ids.map(destinationId => ({ dashboardId, destinationId })) });
}

export async function createDashboard(prisma:PrismaClient,input:Record<string,unknown>) {
  const name = nullableString(input.name);
  validatePresence({ name });
  const linkedDestinations = destinationIds(input.alert_destination_ids);
  const now = new Date();
  return prisma.$transaction(async transaction => {
    const created = await transaction.dashboard.create({ data: { ...monitoringInput(input), ...alertPolicyInput(input), name, createdAt: now, updatedAt: now } as Prisma.DashboardCreateInput });
    await replaceDestinationLinks(transaction, created.id, linkedDestinations);
    return created;
  });
}

export async function changeDashboard(prisma:PrismaClient,id:string,input:Record<string,unknown>) {
  const name = nullableString(input.name);
  const settings = monitoringInput(input);
  const policy = alertPolicyInput(input);
  const linkedDestinations = destinationIds(input.alert_destination_ids);
  const dashboard = await prisma.$transaction(async transaction => {
    const existing = await lockDashboard(transaction,id);
    validatePresence({ name: name === undefined ? existing.name : name });
    const changed = Object.entries({...settings,...policy}).some(([key,value]) => existing[key as keyof Dashboard] !== value);
    const services = changed ? await transaction.service.findMany({ where: { dashboardId: id }, select: { id: true }, orderBy: { id: 'asc' } }) : [];
    const at = new Date();
    const db = prismaHistoryDatabase(transaction);
    for (const service of services) { await lockService(transaction,service.id,id); await reconcileServiceHistory(db,service.id,at); }
    const updated = await transaction.dashboard.update({ where: { id }, data: { ...settings, ...policy, ...(name === undefined ? {} : { name }), ...(changed ? { monitoringRevision: { increment: 1 } } : {}), updatedAt: timestamp(existing.updatedAt) } });
    if (updated.monitoringEnabled === false && existing.monitoringEnabled) {
      await transaction.service.updateMany({ where: { dashboardId: id }, data: { alertFailureStreak: 0, alertActive: false, alertIncidentId: null, failureScreenshotRequestedIncidentId: null } });
    }
    await replaceDestinationLinks(transaction, id, linkedDestinations);
    if (updated.checkIntervalSeconds !== existing.checkIntervalSeconds) {
      await transaction.service.updateMany({ where: { dashboardId: id }, data: { availabilityCheckRequestedAt: at } });
    }
    for (const service of services) await reconcileServiceHistory(db,service.id,at);
    if (changed) await transaction.serviceCheckJob.updateMany({ where: { status: 'pending', service: { dashboardId: id } }, data: { availableAt: at } });
    return updated;
  }, { timeout: 60_000 });
  return {dashboard,refreshChecks:Object.keys(settings).length>0 || Object.keys(policy).length>0};
}

export async function createService(prisma:PrismaClient,dashboardId:string,input:WritableService) {
  return prisma.$transaction(async transaction => {
    const currentDashboard = await lockDashboard(transaction,dashboardId);
    const now = timestamp(currentDashboard.updatedAt);
    const created = await transaction.service.create({ omit:SERVICE_IMAGE_OMIT, data: { ...input, dashboardId: dashboardId, createdAt: now, updatedAt: now, historyStartedAt: now } });
    await reconcileServiceHistory(prismaHistoryDatabase(transaction),created.id,now);
    await transaction.dashboard.update({ where: { id: dashboardId }, data: { updatedAt: now } });
    return created;
  });
}

export async function changeService(prisma:PrismaClient,dashboardId:string,serviceId:string,attributesInput:Record<string,unknown>) {
  return prisma.$transaction(async transaction => {
    const currentDashboard = await lockDashboard(transaction,dashboardId);
    const existing = await lockService(transaction,serviceId,dashboardId);
    const input = serviceInput(attributesInput,existing);
    const changes: Partial<WritableService> = {};
    for (const field of Object.keys(input) as (keyof WritableService)[]) if (input[field] !== existing[field]) Object.assign(changes,{ [field]: input[field] });
    const targetChanged = ['host','port','http','https','httpPath','bodyAssertKind','bodyAssertExpression','bodyAssertExpected'].some(field => field in changes);
    const now = timestamp(existing.updatedAt > currentDashboard.updatedAt ? existing.updatedAt : currentDashboard.updatedAt);
    const db = prismaHistoryDatabase(transaction);
    await reconcileServiceHistory(db,existing.id,now);
    const updated = await transaction.service.update({ omit:SERVICE_IMAGE_OMIT, where: { id: existing.id }, data: {
      ...changes, ...(targetChanged ? { configRevision: { increment: 1 }, checkedAt: null, httpPathLast: false, httpsPathLast: false,
        bodyAssertLast: null, alertFailureStreak: 0, alertActive: false, alertIncidentId: null, failureScreenshotIncidentId: null, failureScreenshotRequestedIncidentId: null, screenshotCapturedAt: null, screenshotLastError: null,
        httpScreenshot: null, httpScreenshotHash: null, httpScreenshotPreview: null, screenshotCheckedAt: null,
        failureScreenshot: null, failureScreenshotHash: null, failureScreenshotPreview: null, failureScreenshotAt: null } : {}), updatedAt: now,
    } });
    await reconcileServiceHistory(db,existing.id,now);
    if (targetChanged || 'httpPreview' in changes) await transaction.serviceCheckJob.updateMany({ where: { serviceId: existing.id, status: 'pending' }, data: { availableAt: now } });
    await transaction.dashboard.update({ where: { id: dashboardId }, data: { updatedAt: now } });
    return updated;
  });
}
