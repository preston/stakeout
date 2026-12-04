import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Client } from 'pg';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { assertBody, BODY_ASSERT_LIMIT } from '../src/checks/assert-body.ts';
import { describeTransportError } from '../src/checks/tls-reason.ts';
import { evaluateAlert } from '../src/alerts/evaluate.ts';
import { failureScreenshotUrl } from '../src/alerts/payload.ts';
import { bootstrapUser } from '../src/auth/accounts.ts';
import { createApp } from '../src/app.ts';
import { bootstrapDatabase } from '../src/bootstrap.ts';
import { createPrisma } from '../src/db/prisma.ts';
import { SERVER_ROOT } from '../src/db/migrate.ts';
import { checkFailureScreenshot, checkService, checkServiceScreenshot } from '../src/jobs/checkService.ts';
import { claimNextJob, closeJobDatabase, configureJobDatabase, enqueueFailureScreenshot, enqueueServiceCheck, jobDatabase } from '../src/jobs/queue.ts';
import { withPostgres } from './postgres.ts';
import { initializeServerJobs } from '../src/server-jobs/index.ts';
import { claimNextServerJob } from '../src/server-jobs/queue.ts';
import { BUILTIN_ROLE_IDS } from '../src/authorization/assign.ts';
import { executeServerJob } from '../src/server-jobs/executor.ts';

test('body assertions accept text, JSONPath, and XPath, and reject bad or empty expressions', () => {
  const text = Buffer.from('Status: READY');
  assert.equal(assertBody('text', 'READY', null, text).ok, true);
  assert.equal(assertBody('text', 'ready', null, text).ok, false);
  assert.equal(assertBody('text', '   ', null, text).error, 'assertion failed');
  const json = Buffer.from('{"status":"up","n":2}');
  assert.equal(assertBody('jsonpath', '$.status', null, json).ok, true);
  assert.equal(assertBody('jsonpath', '$.status', 'up', json).ok, true);
  assert.equal(assertBody('jsonpath', '$.n', '2', json).ok, true);
  assert.equal(assertBody('jsonpath', '$.missing', null, json).ok, false);
  assert.equal(assertBody('jsonpath', '$.status', 'down', json).ok, false);
  assert.equal(assertBody('jsonpath', '$', null, Buffer.from('not-json')).ok, false);
  const xml = Buffer.from('<health><ok>yes</ok></health>');
  assert.equal(assertBody('xquery', 'boolean(//ok)', null, xml).ok, true);
  assert.equal(assertBody('xquery', 'string(//ok)', null, xml).ok, true);
  assert.equal(assertBody('xquery', 'boolean(//missing)', null, xml).ok, false);
  assert.equal(assertBody('xquery', '//ok', null, Buffer.from('<')).ok, false);
  assert.equal(BODY_ASSERT_LIMIT, 2 * 1024 * 1024);
});

test('TLS failures become stable down reasons without accepting the certificate', () => {
  assert.equal(describeTransportError(Object.assign(new Error('expired'), { code: 'CERT_HAS_EXPIRED' })), 'certificate expired');
  assert.equal(describeTransportError(Object.assign(new Error('self signed'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' })), 'certificate invalid');
  assert.equal(describeTransportError(Object.assign(new Error('name'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' })), 'certificate invalid');
  assert.equal(describeTransportError(new Error('connect ECONNREFUSED')), 'connect ECONNREFUSED');
  assert.equal(failureScreenshotUrl('https://status.example/', 'd', 's', 'a'.repeat(64), true),
    `https://status.example/dashboards/d/services/s/screenshots/v2/${'a'.repeat(64)}/original.png`);
  assert.equal(failureScreenshotUrl('', 'd', 's', 'a'.repeat(64), false), undefined);
  assert.equal(failureScreenshotUrl('', 'd', 's', null, true), undefined);
});

test('confirmed failures alert once, recover once, and a skipped degraded state still alerts on down', async () => {
  await withPostgres(async url => {
    await bootstrapDatabase(url);
    const prisma = createPrisma(url);
    const db = new Client({ connectionString: url });
    await db.connect();
    try {
      const dashboard = await prisma.dashboard.create({ data: { name: 'Alerts', alertConfirmations: 2, alertOnDegraded: false, createdAt: new Date(), updatedAt: new Date() } });
      const service = await prisma.service.create({ data: { dashboardId: dashboard.id, name: 'API', host: 'example.test', createdAt: new Date(), updatedAt: new Date() } });
      const step = (state: 'up' | 'degraded' | 'down') => evaluateAlert(db, {
        serviceId: service.id, state, confirmations: 2, alertOnDegraded: false, alertOnRecovery: true,
      });
      assert.equal(await step('degraded'), null);
      assert.equal(await step('degraded'), null);
      assert.equal((await prisma.service.findUniqueOrThrow({ where: { id: service.id } })).alertActive, false);
      const down = await step('down');
      assert.equal(down?.event, 'service.down');
      assert.equal(down?.enqueueFailureScreenshot, true);
      assert.equal(await step('down'), null);
      const recovered = await step('up');
      assert.equal(recovered?.event, 'service.recovered');
      assert.equal(recovered?.enqueueFailureScreenshot, false);
      assert.equal(await step('up'), null);
      assert.equal((await prisma.service.findUniqueOrThrow({ where: { id: service.id } })).alertFailureStreak, 0);
    } finally {
      await db.end();
      await prisma.$disconnect();
    }
  });
});

test('migration maps XPath expressions and leaves blank queries unset', async () => {
  await withPostgres(async url => {
    const client = new Client({ connectionString: url });
    await client.connect();
    try {
      const root = join(SERVER_ROOT, 'prisma/migrations');
      const names = (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
      const alerts = '20261203140000_alerts_public_assertions';
      const index = names.indexOf(alerts);
      assert.ok(index > 0);
      for (const name of names.slice(0, index)) await client.query(await readFile(join(root, name, 'migration.sql'), 'utf8'));
      const dashboard = randomUUID();
      const kept = randomUUID();
      const blank = randomUUID();
      const now = new Date();
      await client.query(`INSERT INTO "Dashboard"(id,name,"createdAt","updatedAt") VALUES ($1,'Legacy',$2,$2)`, [dashboard, now]);
      await client.query(`INSERT INTO "Service"(id,"dashboardId",name,host,"createdAt","updatedAt","httpXquery","httpXqueryLast")
        VALUES ($1,$2,'Kept','example.test',$3,$3,'//ok',true),($4,$2,'Blank','example.test',$3,$3,'  ',false)`, [kept, dashboard, now, blank]);
      await client.query(`INSERT INTO "ServiceConfiguration"(id,"serviceId",revision,host,port,http,https,"httpPath","httpXquery")
        VALUES ($1,$2,1,'example.test',0,true,false,'','//ok')`, [randomUUID(), kept]);
      await client.query(await readFile(join(root, alerts, 'migration.sql'), 'utf8'));
      const rows = await client.query(`SELECT id,"bodyAssertKind","bodyAssertExpression","bodyAssertLast" FROM "Service" ORDER BY name`);
      assert.deepEqual(rows.rows.find(row => row.id === blank), { id: blank, bodyAssertKind: null, bodyAssertExpression: null, bodyAssertLast: null });
      assert.deepEqual(rows.rows.find(row => row.id === kept), { id: kept, bodyAssertKind: 'xquery', bodyAssertExpression: '//ok', bodyAssertLast: true });
      const configuration = await client.query(`SELECT "bodyAssertKind","bodyAssertExpression" FROM "ServiceConfiguration"`);
      assert.deepEqual(configuration.rows, [{ bodyAssertKind: 'xquery', bodyAssertExpression: '//ok' }]);
      await client.query(`INSERT INTO "ServiceCheckJob"("serviceId",kind) VALUES ($1,'failure_screenshot')`, [kept]);
    } finally { await client.end(); }
  });
});

test('private dashboards, destinations, pauses, and failure screenshots', { timeout: 180_000 }, async () => {
  await withPostgres(async url => {
    await bootstrapDatabase(url);
    configureJobDatabase(url);
    const prisma = createPrisma(url);
    await bootstrapUser(prisma, { bootstrapUsername: 'admin', bootstrapPassword: 'sëcret:password' });
    const received: unknown[] = [];
    const hook = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => { received.push(JSON.parse(Buffer.concat(chunks).toString())); response.writeHead(204).end(); });
    });
    hook.listen(0, '127.0.0.1');
    await once(hook, 'listening');
    const hookAddress = hook.address();
    assert.ok(hookAddress && typeof hookAddress !== 'string');
    const target = createServer((_request, response) => response.writeHead(500).end('down'));
    target.listen(0, '127.0.0.1');
    await once(target, 'listening');
    const targetAddress = target.address();
    assert.ok(targetAddress && typeof targetAddress !== 'string');
    const app = createApp({ prisma, config: { production: false, corsOrigin: 'http://localhost:4200', trustProxy: 1, publicUrl: 'https://status.example', smtp: null } });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${address.port}`;
    const login = await fetch(`${origin}/auth/login`, { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'sëcret:password' }) });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const csrf = ((await login.json()) as { csrfToken: string }).csrfToken;
    const call = async (path: string, method = 'GET', body?: unknown, authenticated = false) => {
      const response = await fetch(`${origin}${path}`, { method, headers: { Accept: 'application/json', ...(authenticated ? { Cookie: cookie, 'X-CSRF-Token': csrf } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) as Record<string, unknown> : null, location: response.headers.get('location') };
    };
    let huge: ReturnType<typeof createServer> | undefined;
    try {
      const capabilities = await call('/admin/alert-destinations/capabilities', 'GET', undefined, true);
      assert.equal(capabilities.status, 200);
      assert.equal(capabilities.body!.smtp, false);
      const created = await call('/admin/alert-destinations', 'POST', { name: 'Hook', kind: 'webhook', config: { url: `http://127.0.0.1:${hookAddress.port}/hook` } }, true);
      assert.equal(created.status, 201);
      const destinationId = String(created.body!.id);
      const duplicateName = await call('/admin/alert-destinations', 'POST', { name: 'Hook', kind: 'webhook', config: { url: `http://127.0.0.1:${hookAddress.port}/hook` } }, true);
      assert.equal(duplicateName.status, 422);
      assert.deepEqual(duplicateName.body!.name, ['has already been taken']);
      const hidden = await call(`/admin/alert-destinations/${destinationId}`, 'PATCH', { config: { url: '' } }, true);
      assert.equal((hidden.body!.config as { url?: string }).url, undefined);
      assert.deepEqual(hidden.body!.secrets, {url:true,apiKey:false});
      const zulip = await call('/admin/alert-destinations', 'POST', { name: 'Chat', kind: 'zulip', config: { siteUrl: 'https://zulip.example', botEmail: 'bot@example.com', apiKey: 'secret-key', stream: 'ops' } }, true);
      assert.equal(zulip.status, 201);
      const keptKey = await call(`/admin/alert-destinations/${String(zulip.body!.id)}`, 'PATCH', { config: { apiKey: '  ' } }, true);
      assert.equal((keptKey.body!.config as { apiKey?: string }).apiKey, undefined);
      assert.equal((keptKey.body!.secrets as {apiKey:boolean}).apiKey, true);
      const copied=await call(`/admin/alert-destinations/${destinationId}/duplicate`,'POST',{name:'Hook copy'},true);
      assert.equal(copied.status,201);
      assert.equal((copied.body!.config as {url?:string}).url,undefined);
      assert.equal((await prisma.alertDestination.findUniqueOrThrow({where:{id:String(copied.body!.id)}})).config && ((await prisma.alertDestination.findUniqueOrThrow({where:{id:String(copied.body!.id)}})).config as {url:string}).url,`http://127.0.0.1:${hookAddress.port}/hook`);
      assert.equal((await call('/admin/users','POST',{username:'operator',displayName:'Operator',password:'operator-password',roleIds:[BUILTIN_ROLE_IDS.Operator]},true)).status,201);
      const operatorLogin=await fetch(`${origin}/auth/login`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'operator',password:'operator-password'})});
      const operatorCookie=operatorLogin.headers.get('set-cookie')!.split(';')[0]!;
      const summaries=await fetch(`${origin}/alert-destinations`,{headers:{Cookie:operatorCookie}});
      assert.equal(summaries.status,200);
      const summary=await summaries.json() as Array<Record<string,unknown>>;
      assert.deepEqual(Object.keys(summary[0]!).sort(),['enabled','id','kind','name']);
      assert.equal((await fetch(`${origin}/admin/alert-destinations`,{headers:{Cookie:operatorCookie}})).status,403);
      assert.equal((await fetch(`${origin}/admin/alert-deliveries`,{headers:{Cookie:operatorCookie}})).status,403);
      const tested = await call(`/admin/alert-destinations/${destinationId}/test`, 'POST', {}, true);
      assert.equal(tested.status, 200);
      assert.equal((received.at(-1) as { event: string }).event, 'destination.test');

      const dashboard = await prisma.dashboard.create({ data: { name: 'Private', isPublic: false, alertConfirmations: 1, createdAt: new Date(), updatedAt: new Date() } });
      await prisma.dashboardAlertDestination.create({ data: { dashboardId: dashboard.id, destinationId } });
      const live = Buffer.from('live-preview');
      const liveHash = createHash('sha256').update(live).digest('hex');
      const service = await prisma.service.create({ data: {
        dashboardId: dashboard.id, name: 'Site', host: '127.0.0.1', port: targetAddress.port, httpPath: '/',
        httpScreenshot: live, httpScreenshotHash: liveHash, alertFailureStreak: 4, alertActive: true,
        createdAt: new Date(), updatedAt: new Date(),
      } });
      assert.equal((await call(`/dashboards/${dashboard.id}`)).status, 404);
      assert.equal((await call(`/dashboards/${dashboard.id}/services/${service.id}/screenshots/v2/${liveHash}/original.png`)).status, 404);
      const editor = await call(`/dashboards/${dashboard.id}`, 'PATCH', { alert_destination_ids: [destinationId] }, true);
      assert.equal((editor.body!.alert_destinations as { id: string }[])[0]?.id, destinationId);
      const renamed = await call(`/dashboards/${dashboard.id}`, 'PATCH', { name: 'Private' }, true);
      assert.equal((renamed.body!.alert_destinations as { id: string }[])[0]?.id, destinationId);
      assert.equal((await call(`/dashboards/${dashboard.id}`, 'GET', undefined, true)).status, 200);
      const image = await fetch(`${origin}/dashboards/${dashboard.id}/services/${service.id}/screenshots/v2/${liveHash}/original.png`, { headers: { Cookie: cookie } });
      assert.equal(image.status, 200);
      assert.equal(Buffer.from(await image.arrayBuffer()).toString(), 'live-preview');

      const paused = await call(`/dashboards/${dashboard.id}`, 'PATCH', { name: 'Private', monitoring_enabled: false }, true);
      assert.equal(paused.status, 200);
      const cleared = await prisma.service.findUniqueOrThrow({ where: { id: service.id } });
      assert.equal(cleared.alertFailureStreak, 0);
      assert.equal(cleared.alertActive, false);
      await prisma.dashboard.update({ where: { id: dashboard.id }, data: { monitoringEnabled: true } });
      await prisma.service.update({ where: { id: service.id }, data: { alertFailureStreak: 3, alertActive: true, bodyAssertKind: 'text', bodyAssertExpression: 'ready' } });
      const retargeted = await call(`/dashboards/${dashboard.id}/services/${service.id}`, 'PATCH', { host: 'changed.example' }, true);
      assert.equal(retargeted.status, 200);
      const reset = await prisma.service.findUniqueOrThrow({ where: { id: service.id } });
      assert.equal(reset.alertActive, false);
      assert.equal(reset.alertFailureStreak, 0);
      assert.equal(reset.httpScreenshot, null);

      const preview = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#ffffff' } }).png().toBuffer();
      const previewHash = createHash('sha256').update(preview).digest('hex');
      const failureHash = 'b'.repeat(64);
      await prisma.service.update({ where: { id: service.id }, data: { host: '127.0.0.1', port: targetAddress.port, httpPath: '/', bodyAssertKind: null, bodyAssertExpression: null, httpScreenshot: preview, httpScreenshotHash: previewHash, failureScreenshotHash: failureHash } });
      await prisma.dashboard.update({ where: { id: dashboard.id }, data: { isPublic: true } });
      assert.equal(await enqueueServiceCheck(service.id), true);
      const job = await claimNextJob('alerts-test', 90_000, 'availability');
      assert.ok(job);
      received.length = 0;
      const recorded = await checkService(job, { chromeUrl: 'http://127.0.0.1:1', publicUrl: 'https://status.example', smtp: null }, AbortSignal.timeout(5000));
      assert.equal(recorded, true);
      assert.equal(received.length, 0, 'observation commits without performing outbound I/O');
      initializeServerJobs();
      const delivery = await claimNextServerJob(prisma, 'alert-delivery');
      assert.ok(delivery);
      await executeServerJob(prisma,delivery.id,'alert-delivery',{publicUrl:'https://status.example'});
      assert.equal(received.length, 1, JSON.stringify(await prisma.serverJob.findUnique({where:{id:delivery.id}})));
      const alert = received[0] as { event: string; failure_screenshot_url?: string; reason: string };
      assert.equal(alert.event, 'service.down');
      assert.equal(alert.failure_screenshot_url, undefined, 'an earlier incident image is never attached');
      assert.match(alert.reason, /HTTP 500/);
      const after = await prisma.service.findUniqueOrThrow({ where: { id: service.id } });
      assert.equal(after.httpScreenshotHash, previewHash);
      assert.equal(after.alertActive, true);
      const failure = await claimNextJob('alerts-shot', 90_000, 'failure_screenshot');
      assert.ok(failure);
      await checkFailureScreenshot(failure, { chromeUrl: 'http://127.0.0.1:1' }, AbortSignal.timeout(5000));
      const preserved = await prisma.service.findUniqueOrThrow({ where: { id: service.id } });
      assert.equal(preserved.httpScreenshotHash, previewHash);
      assert.equal(preserved.failureScreenshotHash, failureHash);
      assert.equal(preserved.failureScreenshotRequestedIncidentId,after.alertIncidentId,'failed captures retain durable demand');
      assert.equal(await prisma.serviceCheckJob.count({where:{serviceId:service.id,kind:'failure_screenshot',status:'pending'}}),1);
      await prisma.service.update({ where: { id: service.id }, data: { httpPathLast: true } });
      await prisma.dashboard.update({ where: { id: dashboard.id }, data: { screenshotDemandUntil: new Date(Date.now() + 120_000) } });
      const shotId = randomUUID();
      await jobDatabase().query(`INSERT INTO "ServiceCheckJob"(id,"serviceId",kind,status,"lockedBy","leaseExpiresAt",attempts,"maxAttempts")
        VALUES ($1,$2,'screenshot','running','preview-test',now()+interval '2 minutes',1,3)`, [shotId, service.id]);
      await checkServiceScreenshot({ id: shotId, serviceId: service.id, kind: 'screenshot', status: 'running', lockedBy: 'preview-test', attempts: 1, maxAttempts: 3 },
        { chromeUrl: 'http://127.0.0.1:1' }, AbortSignal.timeout(5000));
      assert.equal((await prisma.service.findUniqueOrThrow({ where: { id: service.id } })).httpScreenshotHash, previewHash);

      let assertionResponse=Buffer.alloc(BODY_ASSERT_LIMIT+1),assertionStatus=200;
      huge = createServer((_request, response) => { response.writeHead(assertionStatus); response.end(assertionResponse); });
      huge.listen(0, '127.0.0.1');
      await once(huge, 'listening');
      const hugeAddress = huge.address();
      assert.ok(hugeAddress && typeof hugeAddress !== 'string');
      await prisma.service.update({ where: { id: service.id }, data: { port: hugeAddress.port, bodyAssertKind: 'text', bodyAssertExpression: 'needle', alertActive: false, alertFailureStreak: 0, checkedAt: null } });
      await jobDatabase().query(`UPDATE "ServiceCheckJob" SET status='pending',"availableAt"=now(),"lockedBy"=NULL,"leaseExpiresAt"=NULL WHERE "serviceId"=$1 AND kind='availability'`, [service.id]);
      const oversized = await claimNextJob('alerts-size', 90_000, 'availability');
      assert.ok(oversized);
      await checkService(oversized, { chromeUrl: '' }, AbortSignal.timeout(5000));
      const sized = await prisma.service.findUniqueOrThrow({ where: { id: service.id } });
      assert.equal(sized.httpPathLast, false);
      assert.equal(sized.bodyAssertLast, null, 'a body that could not be read has no assertion verdict');
      for (const [body,status,expected] of [['missing',200,false],['needle',200,true],['needle',503,null]] as const) {
        assertionResponse=Buffer.from(body);assertionStatus=status;
        await prisma.service.update({where:{id:service.id},data:{checkedAt:null}});
        await jobDatabase().query(`UPDATE "ServiceCheckJob" SET "availableAt"=now()-interval '1 second' WHERE "serviceId"=$1 AND kind='availability'`,[service.id]);
        const assertionJob=await claimNextJob('assertion-outcome');assert.ok(assertionJob,`expected a due assertion check for ${body}`);
        await checkService(assertionJob,{},AbortSignal.timeout(5000));
        assert.equal((await prisma.service.findUniqueOrThrow({where:{id:service.id}})).bodyAssertLast,expected);
      }
    } finally {
      if (huge) { huge.closeAllConnections(); await new Promise<void>(resolve => huge!.close(() => resolve())); }
      server.closeAllConnections();
      hook.closeAllConnections();
      target.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await new Promise<void>(resolve => hook.close(() => resolve()));
      await new Promise<void>(resolve => target.close(() => resolve()));
      await closeJobDatabase();
      await prisma.$disconnect();
    }
  });
});

test('an obsolete capture cannot replace the current incident and leaves newer demand queued', {timeout:180_000}, async () => {
  await withPostgres(async url => {
    await bootstrapDatabase(url); configureJobDatabase(url);
    const prisma=createPrisma(url);
    const image=await sharp({create:{width:16,height:16,channels:3,background:'#123456'}}).png().toBuffer();
    let begin:()=>void=()=>{};
    let finish:()=>void=()=>{};
    const began=new Promise<void>(resolve=>{begin=resolve;});
    const waiting=new Promise<void>(resolve=>{finish=resolve;});
    let held=true;
    const chrome=createServer(async(request,response)=>{
      request.resume();begin();
      if(held) await waiting;
      response.writeHead(200,{'Content-Type':'image/png'}).end(image);
    });
    chrome.listen(0,'127.0.0.1');await once(chrome,'listening');
    const address=chrome.address();assert.ok(address&&typeof address!=='string');
    const configuration={chromeUrl:`http://127.0.0.1:${address.port}`};
    const first=randomUUID(),second=randomUUID(),now=new Date();
    const dashboard=await prisma.dashboard.create({data:{name:'Capture race',createdAt:now,updatedAt:now}});
    const service=await prisma.service.create({data:{name:'API',host:'example.test',dashboardId:dashboard.id,alertActive:true,alertIncidentId:first,failureScreenshotRequestedIncidentId:first,createdAt:now,updatedAt:now}});
    try {
      await enqueueFailureScreenshot(service.id,first);
      const older=await claimNextJob('capture-old',90_000,'failure_screenshot');assert.ok(older);
      const work=checkFailureScreenshot(older,configuration,AbortSignal.timeout(10_000));
      await began;
      await prisma.service.update({where:{id:service.id},data:{alertIncidentId:second,failureScreenshotRequestedIncidentId:second}});
      await enqueueFailureScreenshot(service.id,second);
      const stillRunning=await prisma.serviceCheckJob.findUniqueOrThrow({where:{id:older.id}});
      assert.equal(stillRunning.incidentId,first);assert.equal(stillRunning.status,'running');
      assert.equal((await prisma.service.findUniqueOrThrow({where:{id:service.id}})).failureScreenshotRequestedIncidentId,second);
      finish();held=false;
      assert.equal(await work,false);
      const unchanged=await prisma.service.findUniqueOrThrow({where:{id:service.id}});
      assert.equal(unchanged.failureScreenshotHash,null);
      assert.equal(unchanged.failureScreenshotRequestedIncidentId,second);
      const newer=await claimNextJob('capture-new',90_000,'failure_screenshot');assert.ok(newer);
      assert.equal(newer.incidentId,second);
      assert.equal(await checkFailureScreenshot(newer,configuration,AbortSignal.timeout(10_000)),true);
      const captured=await prisma.service.findUniqueOrThrow({where:{id:service.id}});
      assert.equal(captured.failureScreenshotIncidentId,second);
      assert.ok(captured.failureScreenshotAt);
      assert.equal(captured.failureScreenshotHash,createHash('sha256').update(image).digest('hex'));
      assert.equal(captured.failureScreenshotRequestedIncidentId,null);
    } finally {
      finish();chrome.closeAllConnections();await new Promise<void>(resolve=>chrome.close(()=>resolve()));
      await closeJobDatabase();await prisma.$disconnect();
    }
  });
});
