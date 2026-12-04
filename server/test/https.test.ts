import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {createServer,request} from 'node:https';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {test} from 'node:test';
import {bootstrapDatabase} from '../src/bootstrap.ts';
import {createPrisma} from '../src/db/prisma.ts';
import {bootstrapUser} from '../src/auth/accounts.ts';
import {createApp} from '../src/app.ts';
import {withPostgres} from './postgres.ts';

test('production session login, restoration and logout over verified local HTTPS', {timeout:180_000},async()=>{
  await withPostgres(async databaseUrl=>{
    await bootstrapDatabase(databaseUrl);
    const prisma=createPrisma(databaseUrl);
    const directory=await mkdtemp(join(tmpdir(),'stakeout-https-'));
    let server:ReturnType<typeof createServer>|undefined;
    try {
      await bootstrapUser(prisma,{bootstrapUsername:'tlsadmin',bootstrapPassword:'tls-password-123'});
      const key=join(directory,'key.pem'),cert=join(directory,'cert.pem');
      await promisify(execFile)('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1','-keyout',key,'-out',cert]);
      const ca=await readFile(cert);
      server=createServer({key:await readFile(key),cert:ca},createApp({prisma,config:{production:true,corsOrigin:'https://localhost',trustProxy:false}}));
      server.listen(0,'127.0.0.1'); await once(server,'listening');
      const address=server.address();assert.ok(address&&typeof address!=='string');
      const call=(path:string,method='GET',body?:unknown,cookie?:string,csrf?:string)=>new Promise<{status:number;headers:import('node:http').IncomingHttpHeaders;body:string}>((resolve,reject)=>{
        const outgoing=request({hostname:'127.0.0.1',port:address.port,path,method,ca,headers:{Origin:'https://localhost',...(body?{'Content-Type':'application/json'}:{}),...(cookie?{Cookie:cookie}:{}),...(csrf?{'X-CSRF-Token':csrf}:{})}},incoming=>{
          let text='';incoming.setEncoding('utf8');incoming.on('data',chunk=>text+=chunk);incoming.on('end',()=>resolve({status:incoming.statusCode!,headers:incoming.headers,body:text}));
        });outgoing.on('error',reject);if(body)outgoing.write(JSON.stringify(body));outgoing.end();
      });
      const login=await call('/auth/login','POST',{username:'tlsadmin',password:'tls-password-123'});
      assert.equal(login.status,200);
      const setCookie=login.headers['set-cookie']![0];
      for(const attribute of [/; Secure/,/; HttpOnly/,/; SameSite=None/,/; Path=\//])assert.match(setCookie,attribute);
      const cookie=setCookie.split(';')[0],csrf=JSON.parse(login.body).csrfToken;
      assert.equal((await call('/auth/session','GET',undefined,cookie)).status,200);
      assert.equal((await call('/auth/logout','POST',{},cookie,csrf)).status,204);
      assert.equal((await call('/auth/session','GET',undefined,cookie)).status,401);
    } finally {if(server){server.closeAllConnections();await new Promise<void>(resolve=>server!.close(()=>resolve()));}await prisma.$disconnect();await rm(directory,{recursive:true,force:true});}
  });
});
