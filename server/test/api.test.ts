import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import type { ServiceListResponse, SessionDto } from '@stakeout/core';
import { bootstrapUser } from '../src/auth/accounts.ts';
import { createApp } from '../src/app.ts';
import { createPrisma } from '../src/db/prisma.ts';
import { bootstrapDatabase } from '../src/bootstrap.ts';
import { withPostgres } from './postgres.ts';
import { readCatalog } from '../src/db/catalog.ts';

test('maintenance commands refuse empty and unmanaged databases without modifying them', {timeout:180_000},async()=>{
  await withPostgres(async databaseUrl=>{
    const client=new Client({connectionString:databaseUrl}); await client.connect();
    const commands=[['src/cli.ts','check','1'],['src/cli.ts','check','5'],['src/cli.ts','verify','queue'],['prisma/seed.ts']];
    try {
      for (const unmanaged of [false,true]) {
        if(unmanaged) await client.query('CREATE TABLE unmanaged(id integer)');
        const before=await readCatalog(client);
        for(const command of commands) {
          await assert.rejects(promisify(execFile)(process.execPath,command,{cwd:fileURLToPath(new URL('..',import.meta.url)),env:{...process.env,STAKEOUT_SERVER_DATABASE_URL:databaseUrl}}),/not initialized|unmanaged/i);
          assert.deepEqual(await readCatalog(client),before);
        }
      }
    } finally {await client.end();}
  });
});

test('JSON API uses flat strict inputs, bounded metadata and scoped reads', {timeout:180_000},async()=>{
  await withPostgres(async databaseUrl=>{
    await bootstrapDatabase(databaseUrl);
    const prisma=createPrisma(databaseUrl);
    await bootstrapUser(prisma,{bootstrapUsername:'admin',bootstrapPassword:'test-password-123'});
    const app=createApp({prisma,config:{production:false,corsOrigin:'http://localhost:4200',trustProxy:true},enqueueDashboardChecks:async()=>0});
    const server=app.listen(0,'127.0.0.1'); await once(server,'listening');
    const address=server.address(); assert.ok(address&&typeof address!=='string');
    const origin=`http://127.0.0.1:${address.port}`;
    let cookie='',csrf='';
    const request=(path:string,method='GET',body?:unknown,authenticated=true,headers:Record<string,string>={})=>fetch(`${origin}${path}`,{method,headers:{Accept:'application/json',...(authenticated?{Cookie:cookie,'X-CSRF-Token':csrf}:{}),...(body===undefined?{}:{'Content-Type':'application/json'}),...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});
    try {
      const login=await request('/auth/login','POST',{username:'admin',password:'test-password-123'},false);
      assert.equal(login.status,200); cookie=login.headers.get('set-cookie')!.split(';')[0]; csrf=((await login.json())as SessionDto).csrfToken;
      assert.equal((await request('/dashboards','POST',{name:'Denied'},false)).status,401);
      assert.equal((await request('/dashboards.json')).status,404);
      assert.equal((await request('/dashboards','GET',undefined,false,{Accept:'*/*'})).status,200);
      const preflight=await request('/dashboards','OPTIONS',undefined,false,{Origin:'http://localhost:4200','Access-Control-Request-Method':'POST'});
      assert.equal(preflight.status,204);assert.equal(preflight.headers.get('access-control-allow-credentials'),'true');
      assert.equal((await request('/dashboards','POST',{dashboard:{name:'Wrapped'}})).status,422);
      const created=await request('/dashboards','POST',{name:'Example'});assert.equal(created.status,201);
      const dashboard=await created.json() as {id:string;name:string};
      assert.equal((await request(`/dashboards/${dashboard.id}`,'PATCH',{public:'false'})).status,422);
      assert.equal((await request(`/dashboards/${dashboard.id}`,'PATCH',{name:'Renamed'})).status,200);
      const createService=await request(`/dashboards/${dashboard.id}/services`,'POST',{name:'Website',host:'example.test',http:true});
      assert.equal(createService.status,201);
      const service=await createService.json() as {id:string};assert.equal('http_screenshot' in service,false);
      assert.equal((await request(`/dashboards/${dashboard.id}/services/${service.id}`,'PATCH',{port:'443'})).status,422);
      assert.equal((await request(`/dashboards/${dashboard.id}/services/${service.id}`,'PATCH',{http:'0'})).status,422);
      const now=new Date();
      await prisma.service.update({where:{id:service.id},data:{httpScreenshot:Buffer.alloc(100000),httpScreenshotHash:'a'.repeat(64)}});
      await prisma.service.createMany({data:Array.from({length:104},(_,i)=>({dashboardId:dashboard.id,name:`Service ${String(i).padStart(3,'0')}`,host:'internal.test',createdAt:now,updatedAt:now}))});
      const first=await (await request(`/dashboards/${dashboard.id}/services?limit=100`)).json() as ServiceListResponse;
      assert.equal(first.services.length,100);assert.equal(first.pagination.total,105);assert.equal(first.pagination.total_pages,2);
      const next=await (await request(`/dashboards/${dashboard.id}/services?page=2`)).json() as ServiceListResponse;
      assert.equal(next.services.length,5);
      assert.ok([...first.services,...next.services].every(row=>!('http_screenshot' in row)));
      const namedEdit=await request(`/dashboards/${dashboard.id}/services/${service.id}`,'PATCH',{name:'Website renamed'});
      assert.equal(namedEdit.status,200);assert.equal('http_screenshot' in await namedEdit.json(),false);
      assert.equal((await prisma.service.findUniqueOrThrow({where:{id:service.id}})).httpScreenshot?.length,100000,'metadata-only edits preserve stored bytes');
      assert.ok(JSON.stringify(first).length<200000,'metadata response excludes stored image bytes');
      assert.equal((await request(`/dashboards/${dashboard.id}/services?limit=101`)).status,400);
      const empty=await (await request(`/dashboards/${dashboard.id}/services?ids=`)).json() as ServiceListResponse;assert.equal(empty.services.length,0);
      const search=await (await request(`/dashboards/${dashboard.id}/services?text=web`)).json() as ServiceListResponse;assert.deepEqual(search.services.map(row=>row.id),[service.id]);
      const other=await prisma.dashboard.create({data:{name:'Other',createdAt:now,updatedAt:now}});
      assert.equal((await request(`/dashboards/${other.id}/services/${service.id}`)).status,404);
      const updated=await request(`/dashboards/${dashboard.id}/services/${service.id}`,'PATCH',{host:'changed.test'});
      assert.equal(updated.status,200);assert.equal('http_screenshot' in await updated.json(),false);
      assert.equal((await prisma.service.findUniqueOrThrow({where:{id:service.id}})).httpScreenshot,null);
      const status=await request('/status');assert.equal(status.status,200);
      assert.equal((await request('/health/worker', 'GET',undefined,false)).status,503);
      assert.equal((await request(`/dashboards/${dashboard.id}`,'DELETE')).status,200);
      assert.equal(await prisma.service.count({where:{dashboardId:dashboard.id}}),0);
    } finally {server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await prisma.$disconnect();}
  });
});
