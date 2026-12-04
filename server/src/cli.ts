// Author: Preston Lee

import { readFile } from 'node:fs/promises';
import { workerHealth } from './system/health.ts';
import { createPrisma } from './db/prisma.ts';
import { readConfig } from './config.ts';
import { assertDatabaseReady } from './bootstrap.ts';
import { configureJobDatabase, closeJobDatabase, enqueueStaleServiceChecks, jobDatabase } from './jobs/queue.ts';
import { fetchScreenshot, SCREENSHOT_TIMEOUT_MS } from './jobs/checkService.ts';

async function main(): Promise<void> {
  const [command, argument] = process.argv.slice(2);
  if (!(command === 'check' && ['1', '5'].includes(argument ?? '') || command === 'verify' && ['chrome', 'queue', 'worker'].includes(argument ?? ''))) {
    throw new Error('Usage: cli.ts check <1|5> | verify <chrome|queue|worker>');
  }
  const config = readConfig();
  if (command === 'verify' && argument === 'chrome') {
    const screenshot = await fetchScreenshot('about:blank', config, AbortSignal.timeout(SCREENSHOT_TIMEOUT_MS));
    if (!screenshot) throw new Error('Chrome verification failed: Browserless did not return a PNG screenshot.');
    console.info('Chrome verification: Browserless returned PNG (OK)');
    return;
  }
  await assertDatabaseReady(config.databaseUrl);
  if (command === 'verify' && argument === 'worker') {
    const prisma = createPrisma(config.databaseUrl);
    try {
      const identityFile = process.env.STAKEOUT_SERVER_WORKER_ID_FILE;
      const id = identityFile ? (await readFile(identityFile, 'utf8')).trim() : undefined;
      const report = await workerHealth(prisma, new Date(), id);
      if (report.status !== 'ok') throw new Error(report.reasons.join(' '));
      console.info('Worker verification: heartbeat, scheduling and observation freshness OK');
    } finally { await prisma.$disconnect(); }
    return;
  }
  configureJobDatabase(config.databaseUrl);
  try {
    if (command === 'check') {
      const count = await enqueueStaleServiceChecks(Number(argument) * 60_000);
      console.info(`Scheduled ${count} missing availability jobs older than ${argument} minute(s), respecting dashboard monitoring and check intervals.`);
    } else {
      const { rows } = await jobDatabase().query<{ kind: string; status: string; count: string }>('SELECT kind, status, count(*)::text AS count FROM "ServiceCheckJob" GROUP BY kind, status ORDER BY kind, status');
      console.info('Queue verification: PostgreSQL connection OK');
      for (const row of rows) console.info(`  ${row.kind} ${row.status}: ${row.count}`);
      if (!rows.length) console.info('  Queue is empty.');
    }
  } finally {
    await closeJobDatabase();
  }
}

main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
