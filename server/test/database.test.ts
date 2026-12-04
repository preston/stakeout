import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { Client } from 'pg';
import { withPostgres } from './postgres.ts';
import { bootstrapDatabase, assertDatabaseReady, DatabaseNotReadyError } from '../src/bootstrap.ts';
import { readCatalog, catalogDifference } from '../src/db/catalog.ts';
import { BASELINE, BOOTSTRAP_LOCK, SERVER_ROOT } from '../src/db/migrate.ts';
import { createPrisma } from '../src/db/prisma.ts';
import { readConfig } from '../src/config.ts';
import { evaluateAlert } from '../src/alerts/evaluate.ts';

const run = promisify(execFile);
const LAST_RAILS_VERSION = '20260204200000'; // Historical migration fixture only.
const AUDIT_MIGRATION = '20261204000000_audit_remediation';
const APPLIED_AUDIT_CHECKSUM = '2bc5bd56a6e99d2adda18dd5029ee36df786df45909664ac230ae12bd332fb05';
const names = [BASELINE, '20261019000100_retire_rails', '20261019000200_service_check_jobs', '20261019000300_screenshot_previews', '20261019000400_users_and_prisma_names', '20261019000500_availability_history', '20261019000600_requested_availability_checks', '20261203140000_alerts_public_assertions', '20261203180000_sso_rbac_scim', '20261203200000_server_jobs', AUDIT_MIGRATION, '20261204010000_alert_delivery_and_incident_upgrade'];
const migrationSql = (name: string) => readFile(join(SERVER_ROOT, 'prisma/migrations', name, 'migration.sql'), 'utf8');
async function clientFor<T>(url: string, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url, options: '-c timezone=UTC' });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}
async function legacy(client: Client): Promise<void> {
  await client.query(await migrationSql(BASELINE));
  await client.query('INSERT INTO schema_migrations(version) VALUES($1)', [LAST_RAILS_VERSION]);
  await client.query(`INSERT INTO ar_internal_metadata(key,value,created_at,updated_at)
    VALUES('environment','production',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`);
}
async function resolve(url: string, name: string): Promise<void> {
  const require = createRequire(import.meta.url);
  const cli = join(dirname(require.resolve('prisma/package.json')), 'build/index.js');
  await run(process.execPath, [cli, 'migrate', 'resolve', '--applied', name, '--config', join(SERVER_ROOT, 'prisma.config.ts')], {
    cwd: SERVER_ROOT, env: { ...process.env, STAKEOUT_SERVER_DATABASE_URL: url },
  });
}

/** Recreate the ten-migration development prefix before audit remediation. */
async function currentDevelopmentDatabase(url: string): Promise<void> {
  await clientFor(url, async client => { await client.query(await migrationSql(BASELINE)); });
  await resolve(url, BASELINE);
  await clientFor(url, async client => {
    for (const name of names.slice(1, names.indexOf(AUDIT_MIGRATION))) {
      const sql = await migrationSql(name);
      await client.query(sql);
      await client.query(`INSERT INTO _prisma_migrations(id,checksum,migration_name,started_at,finished_at,applied_steps_count)
        VALUES($1,$2,$3,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,1)`, [randomUUID(), createHash('sha256').update(sql).digest('hex'), name]);
    }
  });
}
async function domainSnapshot(client: Client, renamed = false): Promise<unknown> {
  const dashboards = renamed ? '"Dashboard"' : 'dashboards';
  const services = renamed ? '"Service"' : 'services';
  const snapshot = (await client.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(d) ORDER BY id) FROM ${dashboards} d) AS dashboards,
    (SELECT jsonb_agg(to_jsonb(s) - 'http_screenshot_hash' - 'http_screenshot_preview' - 'httpScreenshotHash' - 'httpScreenshotPreview' ORDER BY id) FROM ${services} s) AS services`)).rows[0];
  // Compare logical values across the physical column renames, including microseconds and bytes.
  const added = new Set(['monitoring_enabled','check_interval_seconds','screenshots_enabled','screenshot_interval_seconds',
    'screenshot_demand_until','monitoring_revision','hourly_retention_days','daily_retention_days','availability_retention_days',
    'history_started_at','config_revision','screenshot_checked_at','availability_pruned_before','availability_check_requested_at',
    'public','alert_confirmations','alert_on_degraded','alert_on_recovery','body_assert_kind','body_assert_expression',
    'body_assert_expected','body_assert_last','alert_failure_streak','alert_active','failure_screenshot','failure_screenshot_hash',
    'failure_screenshot_preview','failure_screenshot_at','alert_incident_id','failure_screenshot_incident_id','failure_screenshot_requested_incident_id','screenshot_captured_at','screenshot_last_error']);
  const removed = new Set(['http_xquery','http_xquery_last']);
  const normalize = (value: unknown): unknown => Array.isArray(value) ? value.map(normalize)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value)
      .map(([key, entry]) => [key.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`), normalize(entry)])
      .filter(([key]) => !added.has(String(key)) && !removed.has(String(key)))) : value;
  return normalize(snapshot);
}
async function seedPreservationCases(client: Client): Promise<void> {
  await client.query(`INSERT INTO dashboards(id,name,created_at,updated_at) VALUES
    ('10000000-0000-4000-8000-000000000001','Original','2026-01-02 03:04:05.123456','2026-01-02 03:04:05.654321'),
    ('10000000-0000-4000-8000-000000000002',NULL,'2026-01-02 03:04:05.123456','2026-01-02 03:04:05.654321');
    INSERT INTO services(id,dashboard_id,name,host,port,http,https,http_preview,http_screenshot,checked_at,created_at,updated_at)
    VALUES('20000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','Original','localhost',8081,
    true,false,true,decode('89504e470d0a1a0a0000ff','hex'),'2026-01-02 03:04:05.987654','2026-01-02 03:04:05.123456','2026-01-02 03:04:05.654321'),
    ('20000000-0000-4000-8000-000000000002',NULL,'Nullable legacy row','localhost',0,NULL,NULL,NULL,NULL,NULL,
    '2026-01-02 03:04:05.123456','2026-01-02 03:04:05.654321'),
    ('20000000-0000-4000-8000-000000000003',NULL,'Recently checked','localhost',0,false,false,false,NULL,
    CURRENT_TIMESTAMP AT TIME ZONE 'UTC','2026-01-02 03:04:05.123456','2026-01-02 03:04:05.654321');`);
}

test('fresh and explicitly managed historical schemas converge without changing rows', async () => {
  await withPostgres(async freshUrl => withPostgres(async legacyUrl => {
    let before: unknown;
    await clientFor(legacyUrl, async client => {
      await legacy(client);
      await seedPreservationCases(client);
      before = await domainSnapshot(client);
      const expected = JSON.parse(await readFile(join(SERVER_ROOT, 'prisma/catalogs', `${BASELINE}.json`), 'utf8'));
      assert.equal(catalogDifference(await readCatalog(client), expected), undefined);
    });
    await resolve(legacyUrl, BASELINE);
    await Promise.all([bootstrapDatabase(freshUrl), bootstrapDatabase(freshUrl), bootstrapDatabase(legacyUrl)]);
    await clientFor(legacyUrl, async client => {
      assert.equal((await client.query("SELECT count(*)::int AS count FROM \"ServiceCheckJob\" WHERE status='pending'")).rows[0].count, 2);
      await client.query("UPDATE \"ServiceCheckJob\" SET status='completed',\"completedAt\"=CURRENT_TIMESTAMP");
    });
    await bootstrapDatabase(legacyUrl);
    await assertDatabaseReady(freshUrl);
    await assertDatabaseReady(legacyUrl);
    const freshCatalog = await clientFor(freshUrl, readCatalog);
    await clientFor(legacyUrl, async client => {
      assert.deepEqual(await domainSnapshot(client, true), before);
      const image = (await client.query(`SELECT "httpScreenshot", "httpScreenshotHash", "httpScreenshotPreview"
        FROM "Service" WHERE id='20000000-0000-4000-8000-000000000001'`)).rows[0];
      assert.equal(image.httpScreenshotHash, createHash('sha256').update(image.httpScreenshot).digest('hex'));
      assert.equal(image.httpScreenshotPreview, null);
      const policy = (await client.query('SELECT * FROM "Dashboard" ORDER BY id LIMIT 1')).rows[0];
      assert.equal(policy.monitoringEnabled,true);
      assert.equal(policy.checkIntervalSeconds,60);
      assert.equal(policy.hourlyRetentionDays,14);
      assert.equal(policy.dailyRetentionDays,null);
      assert.equal(policy.availabilityRetentionDays,null);
      assert.ok(policy.historyStartedAt > new Date('2026-01-02T03:04:05Z'));
      assert.equal((await client.query('SELECT count(*)::integer n FROM "AvailabilityInterval"')).rows[0].n,0,
        'legacy checks are not extrapolated into historical availability');
      assert.deepEqual(await readCatalog(client), freshCatalog);
      assert.equal((await client.query('SELECT count(*)::int AS count FROM "ServiceCheckJob"')).rows[0].count, 2);
      assert.equal((await client.query("SELECT count(*)::int AS count FROM \"ServiceCheckJob\" WHERE status='pending'")).rows[0].count, 0);
      assert.equal((await client.query(`SELECT count(*)::int AS count FROM information_schema.tables
        WHERE table_schema='public' AND (table_name LIKE 'solid_queue_%' OR table_name IN ('schema_migrations','ar_internal_metadata'))`)).rows[0].count, 0);
      const ledger = (await client.query('SELECT migration_name,checksum FROM _prisma_migrations ORDER BY migration_name')).rows;
      assert.deepEqual(ledger.map(row => row.migration_name), names);
      for (const row of ledger) assert.equal(row.checksum, createHash('sha256').update(await migrationSql(row.migration_name)).digest('hex'));
    });
    const prisma = createPrisma(legacyUrl);
    try {
      assert.equal((await prisma.service.findUniqueOrThrow({ where: { id: '20000000-0000-4000-8000-000000000001' } })).port, 8081);
      assert.equal((await prisma.dashboard.findUniqueOrThrow({ where: { id: '10000000-0000-4000-8000-000000000002' } })).name, null);
    } finally { await prisma.$disconnect(); }
  }));
});

test('renaming preserves existing screenshot variants and in-flight queue leases', async () => {
  await withPostgres(async url => {
    await clientFor(url, async client => {
      await legacy(client);
      for (const name of names.slice(1, 4)) await client.query(await migrationSql(name));
      await seedPreservationCases(client);
      await client.query(`UPDATE services SET http_screenshot_hash=repeat('a',64),http_screenshot_preview=decode('0011ff','hex')
        WHERE id='20000000-0000-4000-8000-000000000001'`);
      await client.query(`INSERT INTO service_check_jobs(service_id,status,locked_by,lease_expires_at,attempts,max_attempts,last_error)
        VALUES('20000000-0000-4000-8000-000000000001','running','original-claim',CURRENT_TIMESTAMP+INTERVAL '1 hour',2,5,'retained diagnostic')`);
    });
    for (const name of names.slice(0, 4)) await resolve(url, name);
    const snapshot = async (renamed: boolean) => clientFor(url, async client => {
      const rows = await client.query(`SELECT
        (SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM ${renamed ? '"Service"' : 'services'} s) AS services,
        (SELECT jsonb_agg(to_jsonb(j) ORDER BY id) FROM ${renamed ? '"ServiceCheckJob"' : 'service_check_jobs'} j) AS jobs`);
      const normalize = (value: unknown): unknown => Array.isArray(value) ? value.map(normalize)
        : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`), normalize(entry)])) : value;
      return normalize(rows.rows);
    });
    const before = await snapshot(false);
    // Verify the rename itself still preserves every screenshot byte and lease.
    await clientFor(url, async client => { await client.query(await migrationSql(names[4]!)); });
    assert.deepEqual(await snapshot(true), before);
    await resolve(url,names[4]!);
    // The next migration deliberately replaces transient claims with reusable tasks.
    await bootstrapDatabase(url);
    await clientFor(url, async client => {
      const jobs = (await client.query('SELECT kind,status,"lockedBy",attempts FROM "ServiceCheckJob" ORDER BY kind')).rows;
      assert.deepEqual(jobs,[{kind:'availability',status:'pending',lockedBy:null,attempts:0},
        {kind:'screenshot',status:'pending',lockedBy:null,attempts:0}]);
      const image=(await client.query(`SELECT "httpScreenshotHash","httpScreenshotPreview" FROM "Service"
        WHERE id='20000000-0000-4000-8000-000000000001'`)).rows[0];
      assert.equal(image.httpScreenshotHash,'a'.repeat(64));
      assert.equal(image.httpScreenshotPreview.toString('hex'),'0011ff');
    });
    await assertDatabaseReady(url);
  });
});

test('startup resumes after baseline resolution or a completed intermediate migration', async () => {
  for (const prefixLength of [1, 2, 3, 4, 5, 6, 7]) await withPostgres(async url => {
    await clientFor(url, legacy);
    await resolve(url, BASELINE);
    for (const name of names.slice(1, prefixLength)) {
      await clientFor(url, async client => { await client.query(await migrationSql(name)); });
      await resolve(url, name);
    }
    await assert.rejects(assertDatabaseReady(url), DatabaseNotReadyError);
    await bootstrapDatabase(url);
    await assertDatabaseReady(url);
  });
});

test('operator recovery accepts obsolete rolled-back checksums while validating active history', async () => {
  await withPostgres(async url => {
    await bootstrapDatabase(url);
    await clientFor(url, async client => {
      // A failed original script was rolled back and corrected before the
      // successful current script. Prisma preserves both attempts in its ledger.
      await client.query(`INSERT INTO _prisma_migrations(id,checksum,migration_name,started_at,rolled_back_at,logs)
        VALUES('10000000-0000-4000-8000-000000000001',repeat('0',64),'20261019000200_service_check_jobs',
          CURRENT_TIMESTAMP-INTERVAL '2 minutes',CURRENT_TIMESTAMP-INTERVAL '1 minute','Original SQL failed before operator repair')`);
    });
    await bootstrapDatabase(url);
    await assertDatabaseReady(url);
    await clientFor(url, async client => {
      assert.equal((await client.query("SELECT checksum FROM _prisma_migrations WHERE id='10000000-0000-4000-8000-000000000001'")).rows[0].checksum, '0'.repeat(64));
      await client.query("UPDATE _prisma_migrations SET checksum=repeat('1',64) WHERE migration_name='20261019000200_service_check_jobs' AND rolled_back_at IS NULL");
    });
    await assert.rejects(bootstrapDatabase(url), /history diverges/);
    await assert.rejects(assertDatabaseReady(url), /history diverges/);
  });
});

test('unknown and drifted legacy schemas are rejected before any Prisma history is written', async () => {
  const variants = [
    'CREATE TABLE unexpected(id integer)',
    'ALTER TABLE services ADD COLUMN surprise text',
    'DROP INDEX index_services_on_dashboard_id_and_name',
    "CREATE VIEW unexpected AS SELECT id FROM services",
    "CREATE DOMAIN unexpected AS text CHECK (VALUE <> '')",
    "UPDATE schema_migrations SET version='20260204210000'",
    "INSERT INTO schema_migrations(version) VALUES('29990101000000')",
  ];
  for (const sql of variants) await withPostgres(async url => clientFor(url, async client => {
    await legacy(client);
    await client.query(sql);
    const before = await readCatalog(client);
    await assert.rejects(bootstrapDatabase(url), /Unmanaged database|Startup refused|does not match/);
    assert.deepEqual(await readCatalog(client), before);
    assert.equal((await client.query("SELECT to_regclass('public._prisma_migrations') AS name")).rows[0].name, null);
  }));
});

test('current Prisma development schema upgrades forward preserving users, history, images and active job leases', { timeout: 180_000 }, async () => {
  await withPostgres(async url => {
    await currentDevelopmentDatabase(url);
    let before: unknown;
    await clientFor(url, async client => {
      await client.query(`INSERT INTO "Dashboard"(id,name,"createdAt","updatedAt") VALUES
        ('10000000-0000-4000-8000-000000000001','Development data',now(),now());
        INSERT INTO "Service"(id,"dashboardId",name,host,http,"createdAt","updatedAt","httpScreenshot","httpScreenshotHash","failureScreenshot","failureScreenshotAt","failureScreenshotHash","alertActive","alertFailureStreak")
        VALUES('20000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','Retained','localhost',true,now(),now(),decode('0102ff','hex'),repeat('a',64),decode('abcd','hex'),now(),repeat('d',64),true,3);
        INSERT INTO "User"(id,username,"displayName","updatedAt","scimManaged","scimUsername","scimExternalId","ssoIssuer","ssoSubject")
        VALUES('30000000-0000-4000-8000-000000000001','retained','Retained User',now(),true,'Retained','immutable-retained','https://issuer.example.test','subject-retained');
        INSERT INTO "Session"("userId","tokenHash","csrfToken","expiresAt")
        VALUES('30000000-0000-4000-8000-000000000001',repeat('b',64),repeat('c',64),now()+interval '1 day');
        INSERT INTO "ServerJob"("jobType",status,"lockedBy","leaseExpiresAt",attempt,"maxAttempts","payloadJson")
        VALUES('history.prune','running','retained-lease',now()+interval '1 hour',2,3,'{}');
        INSERT INTO "ServiceConfiguration"(id,"serviceId",revision,host,port,http,https,"httpPath")
        VALUES('40000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001',1,'localhost',0,true,false,'');
        INSERT INTO "AvailabilityInterval"("serviceId","configurationId","startedAt","endedAt","lastObservedAt",state,"httpState","httpStatus")
        VALUES('20000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001',now()-interval '2 hours',now()-interval '1 hour',now()-interval '1 hour','up','up',200);
        INSERT INTO "PerformanceAggregate"("serviceId",resolution,"bucketStart","httpCount","httpResponseCount","httpDurationSum")
        VALUES('20000000-0000-4000-8000-000000000001','hour',date_trunc('hour',now())-interval '1 hour',60,60,120);`);
      before = (await client.query(`SELECT
        (SELECT jsonb_agg(to_jsonb(u)) FROM "User" u) AS users,
        (SELECT jsonb_agg(to_jsonb(s)) FROM "Session" s) AS sessions,
        (SELECT jsonb_agg(to_jsonb(s)) FROM "Service" s) AS services,
        (SELECT jsonb_agg(to_jsonb(j)) FROM "ServerJob" j) AS jobs,
        (SELECT jsonb_agg(to_jsonb(c)) FROM "ServiceConfiguration" c) AS configurations,
        (SELECT jsonb_agg(to_jsonb(i)) FROM "AvailabilityInterval" i) AS intervals,
        (SELECT jsonb_agg(to_jsonb(a)) FROM "PerformanceAggregate" a) AS aggregates`)).rows[0];
    });
    await assert.rejects(assertDatabaseReady(url), DatabaseNotReadyError);
    await bootstrapDatabase(url); await assertDatabaseReady(url);
    await clientFor(url, async client => {
      const after = (await client.query(`SELECT
        (SELECT jsonb_agg(to_jsonb(u)) FROM "User" u) AS users,
        (SELECT jsonb_agg(to_jsonb(s)) FROM "Session" s) AS sessions,
        (SELECT jsonb_agg(to_jsonb(s) - 'alertIncidentId' - 'failureScreenshotIncidentId' - 'failureScreenshotRequestedIncidentId' - 'screenshotCapturedAt' - 'screenshotLastError') FROM "Service" s) AS services,
        (SELECT jsonb_agg(to_jsonb(j) - 'retryUntil') FROM "ServerJob" j) AS jobs,
        (SELECT jsonb_agg(to_jsonb(c)) FROM "ServiceConfiguration" c) AS configurations,
        (SELECT jsonb_agg(to_jsonb(i)) FROM "AvailabilityInterval" i) AS intervals,
        (SELECT jsonb_agg(to_jsonb(a)) FROM "PerformanceAggregate" a) AS aggregates`)).rows[0];
      assert.deepEqual(after, before);
      assert.equal((await client.query('SELECT "screenshotCapturedAt" FROM "Service"')).rows[0].screenshotCapturedAt, null,
        'historical image capture times remain unknown');
      assert.equal((await client.query('SELECT count(*)::int n FROM _prisma_migrations WHERE rolled_back_at IS NULL')).rows[0].n, names.length);
      const active = (await client.query('SELECT "alertActive","alertIncidentId","failureScreenshotRequestedIncidentId","failureScreenshotIncidentId","failureScreenshot" FROM "Service"')).rows[0];
      assert.equal(active.alertActive, true, 'migration preserves the active incident');
      assert.match(active.alertIncidentId, /^[0-9a-f-]{36}$/);
      assert.equal(active.failureScreenshotRequestedIncidentId, active.alertIncidentId, 'a fresh incident capture remains pending');
      assert.equal(active.failureScreenshotIncidentId, null, 'the old failure image has unknown incident provenance');
      assert.equal(active.failureScreenshot.toString('hex'), 'abcd', 'the existing image remains available without being assigned to the new incident');
      const recovery = await evaluateAlert(client, { serviceId: '20000000-0000-4000-8000-000000000001', state: 'up', confirmations: 2, alertOnDegraded: true, alertOnRecovery: true });
      assert.equal(recovery?.event, 'service.recovered'); assert.equal(recovery?.incidentId, active.alertIncidentId);
      assert.equal(recovery?.failureScreenshotHash, null, 'recovery never attaches an image from an unknown incident');
    });
  });
});

test('the applied audit migration keeps its original checksum', async () => {
  assert.equal(createHash('sha256').update(await migrationSql(AUDIT_MIGRATION)).digest('hex'), APPLIED_AUDIT_CHECKSUM,
    'changes after this applied migration belong in a new forward migration');
});

test('the original audit schema upgrades forward without rewriting history or existing incidents', { timeout: 180_000 }, async () => {
  await withPostgres(async url => {
    await currentDevelopmentDatabase(url);
    const originalSql = await migrationSql(AUDIT_MIGRATION);
    assert.equal(createHash('sha256').update(originalSql).digest('hex'), APPLIED_AUDIT_CHECKSUM);
    const dashboardId = '10000000-0000-4000-8000-000000000001';
    const legacyService = '20000000-0000-4000-8000-000000000001';
    const validService = '20000000-0000-4000-8000-000000000002';
    const inactiveService = '20000000-0000-4000-8000-000000000003';
    const recoveredService = '20000000-0000-4000-8000-000000000004';
    const validIncident = '50000000-0000-4000-8000-000000000001';
    const previousIncident = '50000000-0000-4000-8000-000000000002';
    const deliveryId = '70000000-0000-4000-8000-000000000001';
    let originalLedger: unknown;
    let retainedData: unknown;
    const snapshot = async (client: Client) => {
      const result: Record<string, unknown> = {};
      for (const table of ['Dashboard', 'User', 'Session', 'ServiceConfiguration', 'AvailabilityInterval', 'PerformanceAggregate',
        'ServiceCheckJob', 'ServerJob', 'AlertDestination', 'DashboardAlertDestination', 'AlertEvent', 'AlertDelivery', 'WorkerRuntime', 'SsoLinkAttempt']) {
        result[table] = (await client.query(`SELECT jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text) AS rows FROM "${table}" t`)).rows[0].rows;
      }
      result.Service = (await client.query(`SELECT jsonb_agg(to_jsonb(s) - 'alertIncidentId' - 'failureScreenshotRequestedIncidentId' ORDER BY id) AS rows FROM "Service" s`)).rows[0].rows;
      return result;
    };
    await clientFor(url, async client => {
      await client.query(originalSql);
      await client.query(`INSERT INTO _prisma_migrations(id,checksum,migration_name,started_at,finished_at,applied_steps_count)
        VALUES($1,$2,$3,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,1)`, [randomUUID(), APPLIED_AUDIT_CHECKSUM, AUDIT_MIGRATION]);
      await client.query(`INSERT INTO "Dashboard"(id,name,"createdAt","updatedAt") VALUES
        ($1,'Original audit deployment',now(),now())`,[dashboardId]);
      await client.query(`INSERT INTO "Service"(id,"dashboardId",name,host,http,"createdAt","updatedAt","alertActive","alertFailureStreak","alertIncidentId","failureScreenshotRequestedIncidentId","failureScreenshotIncidentId","failureScreenshot","failureScreenshotHash","httpScreenshot","httpScreenshotHash") VALUES
        ($2,$1,'Legacy active','localhost',true,now(),now(),true,3,NULL,NULL,NULL,decode('abcd','hex'),repeat('a',64),decode('0102ff','hex'),repeat('b',64)),
        ($3,$1,'Valid active','localhost',true,now(),now(),true,2,$6,$6,$7,decode('cdef','hex'),repeat('c',64),NULL,NULL),
        ($4,$1,'Inactive','localhost',true,now(),now(),false,0,NULL,NULL,NULL,decode('0102','hex'),repeat('d',64),NULL,NULL),
        ($5,$1,'Recovered','localhost',true,now(),now(),false,0,$7,NULL,$7,decode('0304','hex'),repeat('e',64),NULL,NULL)`,
      [dashboardId,legacyService,validService,inactiveService,recoveredService,validIncident,previousIncident]);
      await client.query(`INSERT INTO "User"(id,username,"displayName","updatedAt","scimManaged","scimUsername","scimExternalId")
        VALUES('30000000-0000-4000-8000-000000000001','retained-audit-user','Retained audit user',now(),true,'RetainedAudit','immutable-audit');
        INSERT INTO "Session"(id,"userId","tokenHash","csrfToken","expiresAt")
        VALUES('35000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001',repeat('1',64),repeat('2',64),now()+interval '1 day');
        INSERT INTO "ServiceConfiguration"(id,"serviceId",revision,host,port,http,https,"httpPath")
        VALUES('40000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001',1,'localhost',0,true,false,'');
        INSERT INTO "AvailabilityInterval"("serviceId","configurationId","startedAt","endedAt","lastObservedAt",state,"httpState","httpStatus")
        VALUES('20000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001',now()-interval '2 hours',now()-interval '1 hour',now()-interval '1 hour','up','up',200);
        INSERT INTO "PerformanceAggregate"("serviceId",resolution,"bucketStart","httpCount","httpResponseCount","httpDurationSum")
        VALUES('20000000-0000-4000-8000-000000000001','hour',date_trunc('hour',now())-interval '1 hour',60,60,120);
        INSERT INTO "ServiceCheckJob"("serviceId",kind,status,"lockedBy","leaseExpiresAt",attempts,"maxAttempts")
        VALUES('20000000-0000-4000-8000-000000000001','availability','running','retained-check-lease',now()+interval '1 hour',2,3);
        INSERT INTO "ServerJob"(id,"jobType",status,"lockedBy","leaseExpiresAt",attempt,"maxAttempts","payloadJson")
        VALUES('80000000-0000-4000-8000-000000000001','history.prune','running','retained-admin-lease',now()+interval '1 hour',2,3,'{}');
        INSERT INTO "AlertDestination"(id,name,kind,config) VALUES('60000000-0000-4000-8000-000000000001','Retained hook','webhook','{"url":"http://127.0.0.1/hook"}');
        INSERT INTO "DashboardAlertDestination"("dashboardId","destinationId")
        VALUES('10000000-0000-4000-8000-000000000001','60000000-0000-4000-8000-000000000001');
        INSERT INTO "AlertEvent"(id,"serviceId","dashboardId","incidentId","payloadJson")
        VALUES('65000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000001','50000000-0000-4000-8000-000000000001','{"event":"service.down"}');
        INSERT INTO "AlertDelivery"(id,"eventId","destinationId",deadline)
        VALUES('70000000-0000-4000-8000-000000000001','65000000-0000-4000-8000-000000000001','60000000-0000-4000-8000-000000000001',now()+interval '1 day');
        INSERT INTO "ServerJob"("jobType","payloadJson","idempotencyKey","retryUntil")
        VALUES('alert.deliver','{"deliveryId":"70000000-0000-4000-8000-000000000001"}','alert.deliver:70000000-0000-4000-8000-000000000001',now()+interval '1 day');
        INSERT INTO "WorkerRuntime"(id,hostname,pid,"heartbeatAt") VALUES('90000000-0000-4000-8000-000000000001','retained-worker',123,now());
        INSERT INTO "SsoLinkAttempt"("userId","sessionId","stateHash","expiresAt")
        VALUES('30000000-0000-4000-8000-000000000001','35000000-0000-4000-8000-000000000001',repeat('3',64),now()+interval '10 minutes')`);
      await assert.rejects(client.query('UPDATE "AlertDelivery" SET "nextAttemptAt"=NULL WHERE id=$1',[deliveryId]), { code: '23502' });
      await assert.rejects(client.query(`UPDATE "AlertDelivery" SET status='running' WHERE id=$1`,[deliveryId]), { code: '23514' });
      retainedData = await snapshot(client);
      originalLedger = (await client.query('SELECT * FROM _prisma_migrations ORDER BY migration_name,started_at')).rows;
    });
    await assert.rejects(assertDatabaseReady(url), DatabaseNotReadyError);
    await bootstrapDatabase(url); await assertDatabaseReady(url);
    await clientFor(url, async client => {
      assert.deepEqual(await snapshot(client), retainedData, 'forward schema changes preserve existing rows, images, leases and deliveries');
      const previousLedger = (await client.query('SELECT * FROM _prisma_migrations WHERE migration_name<>$1 ORDER BY migration_name,started_at',[names.at(-1)])).rows;
      assert.deepEqual(previousLedger,originalLedger,'existing migration records are never rewritten');
      const rows = (await client.query('SELECT id,"alertIncidentId","failureScreenshotRequestedIncidentId","failureScreenshotIncidentId" FROM "Service" ORDER BY id')).rows;
      const legacy = rows.find(row=>row.id===legacyService)!;
      assert.match(legacy.alertIncidentId,/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      assert.equal(legacy.failureScreenshotRequestedIncidentId,legacy.alertIncidentId);
      assert.equal(legacy.failureScreenshotIncidentId,null,'unknown historical image remains unassociated');
      assert.deepEqual(rows.find(row=>row.id===validService),{id:validService,alertIncidentId:validIncident,failureScreenshotRequestedIncidentId:validIncident,failureScreenshotIncidentId:previousIncident});
      assert.deepEqual(rows.find(row=>row.id===inactiveService),{id:inactiveService,alertIncidentId:null,failureScreenshotRequestedIncidentId:null,failureScreenshotIncidentId:null});
      assert.deepEqual(rows.find(row=>row.id===recoveredService),{id:recoveredService,alertIncidentId:previousIncident,failureScreenshotRequestedIncidentId:null,failureScreenshotIncidentId:previousIncident});
      await client.query(`UPDATE "AlertDelivery" SET status='running',"nextAttemptAt"=NULL WHERE id=$1`,[deliveryId]);
      assert.deepEqual((await client.query('SELECT status,"nextAttemptAt" FROM "AlertDelivery" WHERE id=$1',[deliveryId])).rows[0],{status:'running',nextAttemptAt:null});
      const recovery = await evaluateAlert(client,{serviceId:legacyService,state:'up',confirmations:2,alertOnDegraded:true,alertOnRecovery:true});
      assert.equal(recovery?.event,'service.recovered'); assert.equal(recovery?.incidentId,legacy.alertIncidentId);
      assert.equal(recovery?.failureScreenshotHash,null);
    });
    await bootstrapDatabase(url);
    await clientFor(url,async client=>{
      const current = (await client.query('SELECT "alertIncidentId","failureScreenshotRequestedIncidentId" FROM "Service" WHERE id=$1',[validService])).rows[0];
      assert.deepEqual(current,{alertIncidentId:validIncident,failureScreenshotRequestedIncidentId:validIncident},'repeated startup cannot regenerate a valid incident or its capture request');
      assert.equal((await client.query('SELECT count(*)::int n FROM _prisma_migrations WHERE rolled_back_at IS NULL')).rows[0].n,names.length);
    });
  });
});

test('SCIM username case conflicts fail migration without merging or modifying either identity', { timeout: 180_000 }, async () => {
  await withPostgres(async url => {
    await currentDevelopmentDatabase(url);
    let before: unknown; let catalog: Awaited<ReturnType<typeof readCatalog>>;
    await clientFor(url, async client => {
      await client.query(`INSERT INTO "User"(username,"displayName","updatedAt","scimManaged","scimUsername","scimExternalId") VALUES
        ('alice1','First identity',now(),true,'Alice','first-immutable'),
        ('alice2','Second identity',now(),true,'ALICE','second-immutable')`);
      before = (await client.query('SELECT * FROM "User" ORDER BY username')).rows;
      catalog = await readCatalog(client);
    });
    await assert.rejects(bootstrapDatabase(url), /Duplicate SCIM usernames.*not be merged/s);
    await clientFor(url, async client => {
      assert.deepEqual((await client.query('SELECT * FROM "User" ORDER BY username')).rows, before);
      assert.deepEqual(await readCatalog(client), catalog);
      assert.equal((await client.query('SELECT count(*)::int n FROM "User"')).rows[0].n, 2);
      assert.equal((await client.query('SELECT count(*)::int n FROM _prisma_migrations')).rows[0].n, names.indexOf(AUDIT_MIGRATION),
        'validation fails before creating an unfinished Prisma migration record');
    });
  });
});

test('managed checksum changes, failed migrations, newer histories and schema drift refuse startup', async () => {
  const variants = [
    "UPDATE _prisma_migrations SET checksum=repeat('0',64) WHERE migration_name='0_legacy_baseline'",
    "UPDATE _prisma_migrations SET checksum=repeat('0',64) WHERE migration_name='20261204000000_audit_remediation'",
    "UPDATE _prisma_migrations SET finished_at=NULL, logs='simulated interruption' WHERE migration_name='20261019000200_service_check_jobs'",
    "UPDATE _prisma_migrations SET migration_name='29990101000000_future' WHERE migration_name='20261019000200_service_check_jobs'",
    `INSERT INTO _prisma_migrations(id,checksum,migration_name,started_at,rolled_back_at)
      VALUES('10000000-0000-4000-8000-000000000001',repeat('0',64),'29990101000000_unknown_rolled_back',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
    'ALTER TABLE "Service" ALTER COLUMN http SET NOT NULL',
    'CREATE UNIQUE INDEX unexpected ON "Dashboard"("createdAt")',
  ];
  for (const sql of variants) await withPostgres(async url => {
    await bootstrapDatabase(url);
    await clientFor(url, async client => {
      await client.query(sql);
      const before = await readCatalog(client);
      const ledger = (await client.query('SELECT * FROM _prisma_migrations ORDER BY migration_name')).rows;
      await assert.rejects(bootstrapDatabase(url), /refused|repair or restore/i);
      await assert.rejects(assertDatabaseReady(url), error => !(error instanceof DatabaseNotReadyError));
      assert.deepEqual(await readCatalog(client), before);
      assert.deepEqual((await client.query('SELECT * FROM _prisma_migrations ORDER BY migration_name')).rows, ledger);
    });
  });
});

test('outer bootstrap lock bounds startup and read-only worker readiness waits for the API', async () => {
  await withPostgres(async url => clientFor(url, async client => {
    await client.query('SELECT pg_advisory_lock($1::bigint)', [BOOTSTRAP_LOCK]);
    await assert.rejects(bootstrapDatabase(url, { lockTimeoutMs: 100 }), /Timed out waiting/);
    await assert.rejects(assertDatabaseReady(url), DatabaseNotReadyError);
    assert.equal((await client.query("SELECT to_regclass('public._prisma_migrations') AS name")).rows[0].name, null);
    await client.query('SELECT pg_advisory_unlock($1::bigint)', [BOOTSTRAP_LOCK]);
    await bootstrapDatabase(url);
    await assertDatabaseReady(url);
  }));
});

test('configuration preserves deployment environment names and validates worker limits lazily', () => {
  assert.throws(() => readConfig({}), /STAKEOUT_SERVER_DATABASE_URL/);
  const config = readConfig({ STAKEOUT_SERVER_DATABASE_URL: 'postgresql://unused/unused', STAKEOUT_SERVER_BOOTSTRAP_USERNAME: 'admin', STAKEOUT_SERVER_BOOTSTRAP_PASSWORD: 'test-password-123' });
  assert.equal(config.port, 3000);
  assert.equal(config.bootstrapUsername, 'admin');
  assert.equal(config.trustProxy, false);
  assert.equal(config.workerConcurrency, 3);
  assert.throws(() => readConfig({ STAKEOUT_SERVER_DATABASE_URL: config.databaseUrl, STAKEOUT_SERVER_WORKER_LEASE_MS: '100' }), /exceed/);
});
