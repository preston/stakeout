import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, access, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { bootstrapDatabase } from '../src/bootstrap.ts';
import { createPrisma } from '../src/db/prisma.ts';
import { closeJobDatabase, configureJobDatabase } from '../src/jobs/queue.ts';
import { runWorker } from '../src/worker.ts';
import { withPostgres } from './postgres.ts';

async function until(predicate:()=>Promise<boolean>,timeoutMs=20_000) {
  const deadline=Date.now()+timeoutMs;
  while(!await predicate()) {if(Date.now()>deadline) throw new Error('Worker acceptance timed out');await delay(20);}
}

test('a slow delivery times out at 15 seconds while availability and scheduler checkpoints advance', {timeout:180_000},async()=>{
  await withPostgres(async url=>{
    await bootstrapDatabase(url);
    const prisma=createPrisma(url),original={...process.env};
    const directory=await mkdtemp(join(tmpdir(),'stakeout-worker-'));
    const identityFile=join(directory,'worker-id');
    let healthy=false,deliveries=0,deliveryAt=0;
    const target=createServer((_request,response)=>response.writeHead(healthy?200:500).end());
    const receiver=createServer((request,_response)=>{request.resume();deliveries++;deliveryAt=Date.now();});
    target.listen(0,'127.0.0.1');receiver.listen(0,'127.0.0.1');
    await Promise.all([once(target,'listening'),once(receiver,'listening')]);
    const targetAddress=target.address(),receiverAddress=receiver.address();
    assert.ok(targetAddress&&typeof targetAddress!=='string'&&receiverAddress&&typeof receiverAddress!=='string');
    const now=new Date();
    const dashboard=await prisma.dashboard.create({data:{name:'Slow delivery',alertConfirmations:1,screenshotsEnabled:false,createdAt:now,updatedAt:now}});
    const service=await prisma.service.create({data:{dashboardId:dashboard.id,name:'API',host:'127.0.0.1',port:targetAddress.port,createdAt:now,updatedAt:now}});
    const destination=await prisma.alertDestination.create({data:{name:'Slow receiver',kind:'webhook',config:{url:`http://127.0.0.1:${receiverAddress.port}`}}});
    await prisma.dashboardAlertDestination.create({data:{dashboardId:dashboard.id,destinationId:destination.id}});
    process.env.STAKEOUT_SERVER_DATABASE_URL=url;
    process.env.STAKEOUT_SERVER_WORKER_CONCURRENCY='1';
    process.env.STAKEOUT_SERVER_SCREENSHOT_WORKER_CONCURRENCY='1';
    process.env.STAKEOUT_SERVER_JOB_WORKER_CONCURRENCY='1';
    process.env.STAKEOUT_SERVER_WORKER_POLL_INTERVAL_MS='20';
    process.env.STAKEOUT_SERVER_WORKER_ID_FILE=identityFile;
    const stop=new AbortController();let worker:Promise<void>|undefined;
    try {
      worker=runWorker(stop.signal);
      await until(async()=>deliveries===1);
      const first=await prisma.service.findUniqueOrThrow({where:{id:service.id}});
      assert.ok(first.checkedAt);
      healthy=true;
      await prisma.service.update({where:{id:service.id},data:{availabilityCheckRequestedAt:new Date()}});
      await prisma.serviceCheckJob.updateMany({where:{serviceId:service.id,kind:'availability'},data:{availableAt:new Date()}});
      await until(async()=>(await prisma.service.findUniqueOrThrow({where:{id:service.id}})).httpPathLast===true);
      assert.equal(await prisma.alertEvent.count(),2,'recovery is persisted while the failure notification is still blocked');
      assert.equal((await prisma.alertDelivery.findFirstOrThrow({orderBy:{createdAt:'asc'}})).status,'running');
      await until(async()=>(await prisma.alertDelivery.findFirstOrThrow({orderBy:{createdAt:'asc'}})).status==='pending');
      assert.ok(Date.now()-deliveryAt>=14_500);
      assert.ok(Date.now()-deliveryAt<18_000,'the network attempt has a wall-clock limit');
      const firstDelivery=await prisma.alertDelivery.findFirstOrThrow({orderBy:{createdAt:'asc'}});
      assert.equal(firstDelivery.attempt,1);
      assert.ok(firstDelivery.lastError);
      const runtime=await prisma.workerRuntime.findFirstOrThrow();
      assert.ok(runtime.schedulerSucceededAt&&runtime.monitoringSchedulerSucceededAt);
      assert.ok(runtime.heartbeatAt.getTime()>now.getTime()+9000);
      await access(identityFile);
      stop.abort();await worker;worker=undefined;
      assert.ok((await prisma.workerRuntime.findUniqueOrThrow({where:{id:runtime.id}})).stoppedAt);
      await assert.rejects(access(identityFile));
    } finally {
      stop.abort();await worker;
      target.closeAllConnections();receiver.closeAllConnections();
      await Promise.all([new Promise<void>(resolve=>target.close(()=>resolve())),new Promise<void>(resolve=>receiver.close(()=>resolve()))]);
      for(const key of Object.keys(process.env)) if(!(key in original)) delete process.env[key];
      Object.assign(process.env,original);
      await closeJobDatabase();await prisma.$disconnect();await rm(directory,{recursive:true,force:true});
    }
  });
});

test('worker startup cleanup covers readiness aborts and identity-file failure', {timeout:180_000},async()=>{
  await withPostgres(async url=>{
    await bootstrapDatabase(url);
    const original={...process.env},prisma=createPrisma(url);
    process.env.STAKEOUT_SERVER_DATABASE_URL=url;
    try {
      const stop=new AbortController();stop.abort();
      await runWorker(stop.signal);
      configureJobDatabase('postgresql://unused/after-abort');await closeJobDatabase();
      process.env.STAKEOUT_SERVER_WORKER_ID_FILE='/nonexistent-stakeout-directory/worker-id';
      await assert.rejects(runWorker(new AbortController().signal),/ENOENT/);
      const runtime=await prisma.workerRuntime.findFirstOrThrow();assert.ok(runtime.stoppedAt);
      configureJobDatabase('postgresql://unused/after-failure');await closeJobDatabase();
    } finally {
      for(const key of Object.keys(process.env)) if(!(key in original)) delete process.env[key];
      Object.assign(process.env,original);await closeJobDatabase();await prisma.$disconnect();
    }
  });
});
