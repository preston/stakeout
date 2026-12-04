import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { deliver, ALERT_ATTEMPT_TIMEOUT_MS } from '../src/alerts/adapters.ts';
import type { AlertPayload } from '../src/alerts/payload.ts';

const payload:AlertPayload={event:'destination.test',event_id:'stable-event',at:new Date().toISOString(),state:null,previous_state:null,reason:null,dashboard:{id:'test',name:'SMTP test'},service:null};

test('SMTP delivers to a local receiver and cancellation closes an active socket', async () => {
  let accepting=true;const sockets=new Set<Socket>();let message='';
  const server=createServer(socket=>{
    sockets.add(socket);socket.on('close',()=>sockets.delete(socket));
    if(!accepting) return;
    socket.write('220 local SMTP\r\n');
    let buffer='',data=false;
    socket.on('data',chunk=>{
      buffer+=chunk.toString();
      while(buffer.includes('\r\n')) {
        const at=buffer.indexOf('\r\n'),line=buffer.slice(0,at);buffer=buffer.slice(at+2);
        if(data) { if(line==='.') {data=false;socket.write('250 accepted\r\n');} else message+=line+'\n'; }
        else if(/^EHLO|^HELO/i.test(line)) socket.write('250 local\r\n');
        else if(/^MAIL|^RCPT/i.test(line)) socket.write('250 OK\r\n');
        else if(/^DATA/i.test(line)) {data=true;socket.write('354 continue\r\n');}
        else if(/^QUIT/i.test(line)) socket.end('221 bye\r\n');
      }
    });
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const address=server.address();assert.ok(address&&typeof address!=='string');
  const smtp={host:'127.0.0.1',port:address.port,user:'',password:'',secure:false,from:'alerts@example.test'};
  try {
    assert.equal(ALERT_ATTEMPT_TIMEOUT_MS,15_000);
    await deliver('email',{to:['ops@example.test']},payload,smtp);
    assert.match(message,/stable-event/);
    accepting=false;
    const abort=new AbortController();
    const connected=once(server,'connection');
    const attempt=deliver('email',{to:['ops@example.test']},payload,smtp,abort.signal);
    const [socket]=await connected as [Socket];
    const closed=once(socket,'close');
    abort.abort(new Error('stopping worker'));
    await assert.rejects(attempt,/stopping worker/);
    await Promise.race([closed,delay(1000).then(()=>{throw new Error('SMTP cancellation left its socket open');})]);
  } finally {for(const socket of sockets) socket.destroy();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});


test('destination errors never echo credential-bearing URLs',async()=>{
  await assert.rejects(deliver('webhook',{url:'http://alice:top-secret@example.test/hook'},payload,null),error=>{
    assert.ok(error instanceof Error);
    assert.doesNotMatch(error.message,/top-secret|alice|example/);
    assert.match(error.message,/connect to the alert destination/);
    return true;
  });
});
