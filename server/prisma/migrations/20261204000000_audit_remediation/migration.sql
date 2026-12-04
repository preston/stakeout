BEGIN;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM "User" WHERE "scimUsername" IS NOT NULL GROUP BY lower("scimUsername") HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'Duplicate SCIM usernames exist. Resolve the conflicting identities before migrating; accounts will not be merged.';
  END IF;
END $$;
ALTER TABLE "Service"
  ADD COLUMN "alertIncidentId" UUID,
  ADD COLUMN "failureScreenshotIncidentId" UUID,
  ADD COLUMN "failureScreenshotRequestedIncidentId" UUID,
  ADD COLUMN "screenshotCapturedAt" TIMESTAMPTZ(6),
  ADD COLUMN "screenshotLastError" TEXT;
-- Preserve active development incidents so their next recovery can emit an
-- event. Existing failure images have unknown incident provenance and stay
-- unassociated; request a fresh capture for the newly identified incident.
UPDATE "Service" SET "alertIncidentId" = gen_random_uuid() WHERE "alertActive";
UPDATE "Service" SET "failureScreenshotRequestedIncidentId" = "alertIncidentId" WHERE "alertActive";
ALTER TABLE "ServiceCheckJob" ADD COLUMN "incidentId" UUID;
ALTER TABLE "ServerJob" ADD COLUMN "retryUntil" TIMESTAMPTZ(6);
ALTER TABLE "ServerJob" DROP CONSTRAINT "ServerJob_maxAttempts_check";
ALTER TABLE "ServerJob" ADD CONSTRAINT "ServerJob_maxAttempts_check" CHECK ("maxAttempts" BETWEEN 1 AND 64);

CREATE UNIQUE INDEX "User_scimUsername_normalized_key" ON "User" (lower("scimUsername")) WHERE "scimUsername" IS NOT NULL;

CREATE TABLE "SsoLinkAttempt" (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), "userId" UUID NOT NULL, "sessionId" UUID NOT NULL,
  "stateHash" VARCHAR(64) NOT NULL UNIQUE, "expiresAt" TIMESTAMPTZ(6) NOT NULL,
  "usedAt" TIMESTAMPTZ(6), "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);
CREATE INDEX "SsoLinkAttempt_expiresAt_idx" ON "SsoLinkAttempt" ("expiresAt");

CREATE TABLE "AlertEvent" (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), sequence BIGSERIAL NOT NULL UNIQUE,
  "serviceId" UUID NOT NULL, "dashboardId" UUID NOT NULL, "incidentId" UUID NOT NULL,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT now(), "payloadJson" JSONB NOT NULL
);
CREATE INDEX "AlertEvent_serviceId_sequence_idx" ON "AlertEvent" ("serviceId", sequence);
CREATE TABLE "AlertDelivery" (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), "eventId" UUID NOT NULL REFERENCES "AlertEvent"(id) ON DELETE CASCADE,
  "destinationId" UUID REFERENCES "AlertDestination"(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','delivered','expired','cancelled','failed')),
  attempt INTEGER NOT NULL DEFAULT 0, "nextAttemptAt" TIMESTAMPTZ(6) DEFAULT now(),
  deadline TIMESTAMPTZ(6) NOT NULL, "lastError" TEXT, "deliveredAt" TIMESTAMPTZ(6),
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT now(), "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  UNIQUE ("eventId", "destinationId")
);
CREATE INDEX "AlertDelivery_status_nextAttemptAt_idx" ON "AlertDelivery"(status,"nextAttemptAt");
CREATE INDEX "AlertDelivery_destinationId_createdAt_idx" ON "AlertDelivery"("destinationId","createdAt");

CREATE TABLE "WorkerRuntime" (
  id UUID PRIMARY KEY, hostname TEXT NOT NULL, pid INTEGER NOT NULL,
  "heartbeatAt" TIMESTAMPTZ(6) NOT NULL, "schedulerSucceededAt" TIMESTAMPTZ(6),
  "monitoringSchedulerSucceededAt" TIMESTAMPTZ(6), "startedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "stoppedAt" TIMESTAMPTZ(6)
);
CREATE INDEX "WorkerRuntime_heartbeatAt_idx" ON "WorkerRuntime"("heartbeatAt");

COMMIT;
