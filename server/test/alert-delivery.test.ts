import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Pool } from 'pg';
import { persistAlertEvent } from '../src/alerts/dispatch.ts';
import type { AlertPayload } from '../src/alerts/payload.ts';
import { bootstrapDatabase } from '../src/bootstrap.ts';
import { createPrisma } from '../src/db/prisma.ts';
import { executeServerJob } from '../src/server-jobs/executor.ts';
import { initializeServerJobs } from '../src/server-jobs/index.ts';
import { cancelServerJob, deleteTerminalServerJobs, requeueStaleServerJobs } from '../src/server-jobs/queue.ts';
import { withPostgres } from './postgres.ts';

test('durable deliveries survive rollback, retry independently in order, expire and cancel', {timeout:180_000}, async () => {
  await withPostgres(async url => {
    await bootstrapDatabase(url);
    initializeServerJobs();
    const prisma = createPrisma(url);
    const pool = new Pool({connectionString:url});
    let fail = true;
    let hang = false;
    let started: (()=>void)|undefined;
    const received: Array<{path:string;payload:AlertPayload}> = [];
    const receiver = createServer((request,response) => {
      const chunks:Buffer[]=[];
      request.on('data',chunk=>chunks.push(chunk));
      request.on('end',()=>{
        received.push({path:request.url!,payload:JSON.parse(Buffer.concat(chunks).toString()) as AlertPayload});
        started?.();
        if (!hang) response.writeHead(request.url==='/first' && fail ? 503 : 204).end();
      });
    });
    receiver.listen(0,'127.0.0.1');
    await once(receiver,'listening');
    const address=receiver.address(); assert.ok(address && typeof address!=='string');
    const base=`http://127.0.0.1:${address.port}`;
    const now=new Date();
    const dashboard=await prisma.dashboard.create({data:{name:'Delivery',createdAt:now,updatedAt:now,isPublic:true}});
    const service=await prisma.service.create({data:{name:'API',host:'example.test',dashboardId:dashboard.id,createdAt:now,updatedAt:now}});
    const first=await prisma.alertDestination.create({data:{name:'First',kind:'webhook',config:{url:`${base}/first`}}});
    const second=await prisma.alertDestination.create({data:{name:'Second',kind:'webhook',config:{url:`${base}/second`}}});
    await prisma.dashboardAlertDestination.createMany({data:[first,second].map(destination=>({dashboardId:dashboard.id,destinationId:destination.id}))});
    const incidentId=randomUUID();
    const payload=(event:AlertPayload['event']='service.down',at=new Date()):AlertPayload=>({event,at:at.toISOString(),state:event==='service.recovered'?'up':'down',previous_state:'up',reason:'test',dashboard:{id:dashboard.id,name:dashboard.name},service:{id:service.id,name:service.name}});
    const event=async (value:AlertPayload,rollback=false)=>{
      const client=await pool.connect();
      try {await client.query('BEGIN');const id=await persistAlertEvent(client,dashboard.id,service.id,incidentId,value);await client.query(rollback?'ROLLBACK':'COMMIT');return id;}
      finally {client.release();}
    };
    const run=async (eventId:string,destinationId=first.id,options:{signal?:AbortSignal;leaseMs?:number}={})=>{
      const delivery=await prisma.alertDelivery.findFirstOrThrow({where:{eventId,destinationId}});
      const job=await prisma.serverJob.findUniqueOrThrow({where:{idempotencyKey:`alert.deliver:${delivery.id}`}});
      await prisma.serverJob.update({where:{id:job.id},data:{status:'running',lockedBy:'delivery-test',leaseExpiresAt:new Date(Date.now()+60_000)}});
      await executeServerJob(prisma,job.id,'delivery-test',{publicUrl:'https://status.example',...options});
      return {delivery:await prisma.alertDelivery.findUniqueOrThrow({where:{id:delivery.id}}),job:await prisma.serverJob.findUniqueOrThrow({where:{id:job.id}})};
    };
    try {
      await event(payload(),true);
      assert.equal(await prisma.alertEvent.count(),0);
      assert.equal(await prisma.alertDelivery.count(),0);
      assert.equal(await prisma.serverJob.count(),0);
      const down=await event(payload());
      const recovery=await event(payload('service.recovered'));
      assert.equal(await prisma.alertDelivery.count(),4);
      assert.equal(await prisma.serverJob.count(),4);
      const deferred=await run(recovery);
      assert.equal(deferred.job.status,'pending');
      assert.equal(deferred.job.attempt,0,'waiting for an earlier event does not consume retries');
      assert.equal(received.length,0);
      const failed=await run(down);
      assert.equal(failed.job.status,'pending');
      assert.equal(failed.delivery.status,'pending');
      assert.equal(failed.delivery.attempt,1);
      assert.ok(failed.job.availableAt.getTime()-Date.now()>55_000);
      const independent=await run(down,second.id);
      assert.equal(independent.delivery.status,'delivered','another destination proceeds during an outage');
      fail=false;
      await prisma.alertDestination.update({where:{id:first.id},data:{config:{url:`${base}/changed`}}});
      await prisma.service.update({where:{id:service.id},data:{failureScreenshotHash:'a'.repeat(64),failureScreenshotIncidentId:incidentId}});
      await prisma.dashboard.update({where:{id:dashboard.id},data:{isPublic:false}});
      const retried=await run(down);
      assert.equal(retried.delivery.status,'delivered');
      assert.equal(retried.delivery.attempt,2);
      assert.equal(received.at(-1)!.path,'/changed','each attempt resolves current destination configuration');
      assert.equal(received.at(-1)!.payload.failure_screenshot_url,undefined,'private dashboards have no outbound image link');
      assert.equal(received[0]!.payload.event_id,received.at(-1)!.payload.event_id,'retries preserve event identity');
      await prisma.dashboard.update({where:{id:dashboard.id},data:{isPublic:true}});
      const recovered=await run(recovery);
      assert.equal(recovered.delivery.status,'delivered');
      assert.equal(received.at(-1)!.payload.event,'service.recovered');
      assert.match(received.at(-1)!.payload.failure_screenshot_url!,/screenshots\/v2\/a{64}\/original.png$/);
      await run(recovery,second.id);
      const expired=await event(payload('service.down',new Date(Date.now()-25*60*60*1000)));
      const before=received.length;
      assert.equal((await run(expired)).delivery.status,'expired');
      assert.equal(received.length,before);
      const disabled=await event(payload());
      await prisma.alertDestination.update({where:{id:first.id},data:{enabled:false}});
      assert.equal((await run(disabled)).delivery.status,'cancelled');
      await prisma.alertDestination.update({where:{id:first.id},data:{enabled:true}});
      const cancellation=await event(payload());
      const cancelledDelivery=await prisma.alertDelivery.findFirstOrThrow({where:{eventId:cancellation,destinationId:first.id}});
      const cancelledJob=await prisma.serverJob.findUniqueOrThrow({where:{idempotencyKey:`alert.deliver:${cancelledDelivery.id}`}});
      await cancelServerJob(prisma,cancelledJob.id);
      assert.equal((await prisma.alertDelivery.findUniqueOrThrow({where:{id:cancelledDelivery.id}})).status,'cancelled');
      // Simulate the process dying after the queue write but before the delivery update.
      await prisma.alertDelivery.update({where:{id:cancelledDelivery.id},data:{status:'pending'}});
      await requeueStaleServerJobs(prisma);
      assert.equal((await prisma.alertDelivery.findUniqueOrThrow({where:{id:cancelledDelivery.id}})).status,'cancelled');

      // A stopped process cannot acknowledge success; stale ownership is recoverable.
      const interrupted=await event(payload());
      const inFlight=await prisma.alertDelivery.findFirstOrThrow({where:{eventId:interrupted,destinationId:first.id}});
      const inFlightJob=await prisma.serverJob.findUniqueOrThrow({where:{idempotencyKey:`alert.deliver:${inFlight.id}`}});
      hang=true;
      const began=new Promise<void>(resolve=>{started=resolve;});
      const running=run(interrupted,first.id,{leaseMs:300});
      await Promise.race([began,delay(5000).then(()=>{throw new Error('delivery did not begin');})]);
      await prisma.serverJob.update({where:{id:inFlightJob.id},data:{lockedBy:'replacement',leaseExpiresAt:new Date(Date.now()-1000)}});
      await Promise.race([running,delay(2000).then(()=>{throw new Error('lease loss did not abort HTTP delivery');})]);
      assert.equal((await prisma.alertDelivery.findUniqueOrThrow({where:{id:inFlight.id}})).status,'running');
      await requeueStaleServerJobs(prisma);
      assert.equal((await prisma.alertDelivery.findUniqueOrThrow({where:{id:inFlight.id}})).status,'pending');
      assert.equal((await prisma.serverJob.findUniqueOrThrow({where:{id:inFlightJob.id}})).status,'pending');
      hang=false;started=undefined;
      assert.equal((await run(interrupted)).delivery.status,'delivered');
      const replayed=received.filter(item=>item.payload.event_id===interrupted);
      assert.equal(replayed.length,2,'uncertain remote acceptance is retried with the same event ID');
      const safety=await event(payload());
      const safetyDelivery=await prisma.alertDelivery.findFirstOrThrow({where:{eventId:safety,destinationId:first.id}});
      const safetyJob=await prisma.serverJob.findUniqueOrThrow({where:{idempotencyKey:`alert.deliver:${safetyDelivery.id}`}});
      await prisma.serverJob.update({where:{id:safetyJob.id},data:{status:'running',lockedBy:'crashed',attempt:62,leaseExpiresAt:new Date(Date.now()-1000)}});
      await requeueStaleServerJobs(prisma);
      const capped=await prisma.serverJob.findUniqueOrThrow({where:{id:safetyJob.id}});
      assert.equal(capped.attempt,63);assert.equal(capped.status,'pending');
      assert.ok(capped.availableAt.getTime()-Date.now()>3_590_000);
      assert.ok(capped.availableAt.getTime()-Date.now()<=3_600_000,'backoff is capped without integer overflow');
      await prisma.serverJob.update({where:{id:safetyJob.id},data:{status:'running',lockedBy:'crashed',leaseExpiresAt:new Date(Date.now()-1000)}});
      await requeueStaleServerJobs(prisma);
      assert.equal((await prisma.serverJob.findUniqueOrThrow({where:{id:safetyJob.id}})).status,'failed');
      assert.equal((await prisma.alertDelivery.findUniqueOrThrow({where:{id:safetyDelivery.id}})).status,'failed');
    } finally {
      receiver.closeAllConnections(); await new Promise<void>(resolve=>receiver.close(()=>resolve()));
      await pool.end();await prisma.$disconnect();
    }
  });
});


test('job-history pruning retains alert crash-recovery evidence until its delivery is terminal', {timeout:180_000}, async () => {
  await withPostgres(async url => {
    await bootstrapDatabase(url);
    const prisma=createPrisma(url),pool=new Pool({connectionString:url});
    try {
      for(const status of ['failed','cancelled'] as const) {
        const now=new Date(),incident=randomUUID();
        const dashboard=await prisma.dashboard.create({data:{name:status,createdAt:now,updatedAt:now}});
        const service=await prisma.service.create({data:{dashboardId:dashboard.id,name:status,host:'example.test',createdAt:now,updatedAt:now}});
        const destination=await prisma.alertDestination.create({data:{name:status,kind:'webhook',config:{url:'http://127.0.0.1:9'}}});
        await prisma.dashboardAlertDestination.create({data:{dashboardId:dashboard.id,destinationId:destination.id}});
        const client=await pool.connect();let eventId:string;
        try {
          await client.query('BEGIN');
          eventId=await persistAlertEvent(client,dashboard.id,service.id,incident,{event:'service.down',at:now.toISOString(),state:'down',previous_state:'up',reason:'test',dashboard:{id:dashboard.id,name:dashboard.name},service:{id:service.id,name:service.name}});
          await client.query('COMMIT');
        } finally {client.release();}
        const delivery=await prisma.alertDelivery.findFirstOrThrow({where:{eventId}});
        const job=await prisma.serverJob.findUniqueOrThrow({where:{idempotencyKey:`alert.deliver:${delivery.id}`}});
        // The process died after committing the queue's terminal state, before its delivery update.
        await prisma.serverJob.update({where:{id:job.id},data:{status,completedAt:new Date()}});
        if(status==='cancelled') await prisma.alertDelivery.update({where:{id:delivery.id},data:{status:'running'}});
        const pruning={statuses:[status],before:null,after:null,limit:0,order:'oldest' as const};
        assert.equal(await deleteTerminalServerJobs(prisma,pruning),0,'unreconciled alert jobs remain available to crash recovery');
        assert.ok(await prisma.serverJob.findUnique({where:{id:job.id}}));
        await requeueStaleServerJobs(prisma);
        assert.equal((await prisma.alertDelivery.findUniqueOrThrow({where:{id:delivery.id}})).status,status);
        assert.equal(await deleteTerminalServerJobs(prisma,pruning),1,'terminal delivery evidence no longer prevents job-history cleanup');
        assert.equal(await prisma.serverJob.findUnique({where:{id:job.id}}),null);
      }
    } finally {await pool.end();await prisma.$disconnect();}
  });
});
