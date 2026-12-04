-- Public dashboards, reusable alert destinations, body assertions, and failure screenshots.
ALTER TABLE "Dashboard"
  ADD COLUMN "public" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "alertConfirmations" INTEGER NOT NULL DEFAULT 2,
  ADD COLUMN "alertOnDegraded" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "alertOnRecovery" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "Dashboard"
  ADD CONSTRAINT "Dashboard_alertConfirmations_check" CHECK ("alertConfirmations" BETWEEN 1 AND 10);

ALTER TABLE "Service"
  ADD COLUMN "bodyAssertKind" VARCHAR,
  ADD COLUMN "bodyAssertExpression" VARCHAR,
  ADD COLUMN "bodyAssertExpected" VARCHAR,
  ADD COLUMN "bodyAssertLast" BOOLEAN,
  ADD COLUMN "alertFailureStreak" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "alertActive" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "failureScreenshot" BYTEA,
  ADD COLUMN "failureScreenshotHash" VARCHAR(64),
  ADD COLUMN "failureScreenshotPreview" BYTEA,
  ADD COLUMN "failureScreenshotAt" TIMESTAMPTZ(6);

UPDATE "Service"
SET "bodyAssertKind" = 'xquery',
    "bodyAssertExpression" = "httpXquery",
    "bodyAssertLast" = "httpXqueryLast"
WHERE "httpXquery" IS NOT NULL AND btrim("httpXquery") <> '';

ALTER TABLE "Service" DROP COLUMN "httpXquery", DROP COLUMN "httpXqueryLast";

ALTER TABLE "Service"
  ADD CONSTRAINT "Service_bodyAssertKind_check"
  CHECK ("bodyAssertKind" IS NULL OR "bodyAssertKind" IN ('text', 'jsonpath', 'xquery'));

ALTER TABLE "ServiceConfiguration"
  ADD COLUMN "bodyAssertKind" VARCHAR,
  ADD COLUMN "bodyAssertExpression" VARCHAR,
  ADD COLUMN "bodyAssertExpected" VARCHAR;

UPDATE "ServiceConfiguration"
SET "bodyAssertKind" = 'xquery',
    "bodyAssertExpression" = "httpXquery"
WHERE "httpXquery" IS NOT NULL AND btrim("httpXquery") <> '';

ALTER TABLE "ServiceConfiguration" DROP COLUMN "httpXquery";

ALTER TABLE "ServiceConfiguration"
  ADD CONSTRAINT "ServiceConfiguration_bodyAssertKind_check"
  CHECK ("bodyAssertKind" IS NULL OR "bodyAssertKind" IN ('text', 'jsonpath', 'xquery'));

ALTER TABLE "ServiceCheckJob" DROP CONSTRAINT "ServiceCheckJob_kind_check";
ALTER TABLE "ServiceCheckJob"
  ADD CONSTRAINT "ServiceCheckJob_kind_check"
  CHECK (kind IN ('availability', 'screenshot', 'failure_screenshot'));

CREATE TABLE "AlertDestination" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "name" VARCHAR NOT NULL,
  "kind" VARCHAR NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "config" JSONB NOT NULL,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AlertDestination_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AlertDestination_name_key" ON "AlertDestination"("name");

ALTER TABLE "AlertDestination"
  ADD CONSTRAINT "AlertDestination_kind_check"
  CHECK (kind IN ('webhook', 'slack', 'discord', 'zulip', 'email'));

CREATE TABLE "DashboardAlertDestination" (
  "dashboardId" UUID NOT NULL,
  "destinationId" UUID NOT NULL,
  CONSTRAINT "DashboardAlertDestination_pkey" PRIMARY KEY ("dashboardId", "destinationId")
);

CREATE INDEX "DashboardAlertDestination_destinationId_idx" ON "DashboardAlertDestination"("destinationId");

ALTER TABLE "DashboardAlertDestination"
  ADD CONSTRAINT "DashboardAlertDestination_dashboardId_fkey"
  FOREIGN KEY ("dashboardId") REFERENCES "Dashboard"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "DashboardAlertDestination"
  ADD CONSTRAINT "DashboardAlertDestination_destinationId_fkey"
  FOREIGN KEY ("destinationId") REFERENCES "AlertDestination"("id") ON DELETE CASCADE ON UPDATE CASCADE;
