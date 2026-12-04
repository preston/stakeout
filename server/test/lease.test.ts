import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { maintainLease } from '../src/jobs/lease.ts';

test('lease polling never overlaps and aborts work after ownership loss', async () => {
  let calls=0;
  let finish:(value:boolean)=>void=()=>{};
  const checked=new Promise<boolean>(resolve=>{finish=resolve;});
  const lease=maintainLease({leaseMs:300,heartbeatCeilingMs:100,heartbeat:()=>{calls++;return checked;}});
  try {
    await delay(350);
    assert.equal(calls,1);
    finish(false);
    await delay(10);
    assert.equal(lease.ownershipLost(),true);
    assert.equal(lease.signal.aborted,true);
  } finally {lease.stop();}
});

test('lease controller propagates shutdown and stops scheduling checks', async () => {
  const shutdown=new AbortController();let calls=0;
  const lease=maintainLease({leaseMs:300,heartbeatCeilingMs:100,heartbeat:async()=>{calls++;return true;},shutdownSignal:shutdown.signal});
  shutdown.abort();assert.equal(lease.signal.aborted,true);lease.stop();
  await delay(150);assert.equal(calls,0);
});
