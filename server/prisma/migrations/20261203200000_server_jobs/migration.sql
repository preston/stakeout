-- Generic asynchronous jobs. High-frequency service checks stay on ServiceCheckJob.
CREATE TABLE "JobSchedule" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "name" TEXT NOT NULL,
  "description" TEXT,
  "jobType" TEXT NOT NULL,
  "payloadJson" JSONB NOT NULL DEFAULT '{}',
  "frequency" TEXT NOT NULL,
  "minuteOfHour" INTEGER NOT NULL DEFAULT 0,
  "hourOfDay" INTEGER NOT NULL DEFAULT 0,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "nextRunAt" TIMESTAMPTZ(6),
  "lastRunAt" TIMESTAMPTZ(6),
  "createdByUserId" UUID,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "JobSchedule_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "JobSchedule_enabled_nextRunAt_idx" ON "JobSchedule"("enabled", "nextRunAt");
CREATE INDEX "JobSchedule_jobType_idx" ON "JobSchedule"("jobType");
CREATE INDEX "JobSchedule_createdByUserId_idx" ON "JobSchedule"("createdByUserId");

ALTER TABLE "JobSchedule"
  ADD CONSTRAINT "JobSchedule_frequency_check" CHECK ("frequency" IN ('every_minute', 'hourly', 'daily')),
  ADD CONSTRAINT "JobSchedule_minuteOfHour_check" CHECK ("minuteOfHour" BETWEEN 0 AND 59),
  ADD CONSTRAINT "JobSchedule_hourOfDay_check" CHECK ("hourOfDay" BETWEEN 0 AND 23);

CREATE TABLE "ServerJob" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "jobType" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "progressPct" INTEGER NOT NULL DEFAULT 0,
  "totalItems" INTEGER NOT NULL DEFAULT 0,
  "processedItems" INTEGER NOT NULL DEFAULT 0,
  "currentStep" INTEGER NOT NULL DEFAULT 0,
  "totalSteps" INTEGER NOT NULL DEFAULT 0,
  "payloadJson" JSONB NOT NULL DEFAULT '{}',
  "resultJson" JSONB,
  "errorMessage" TEXT,
  "availableAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lockedAt" TIMESTAMPTZ(6),
  "lockedBy" TEXT,
  "leaseExpiresAt" TIMESTAMPTZ(6),
  "attempt" INTEGER NOT NULL DEFAULT 0,
  "maxAttempts" INTEGER NOT NULL DEFAULT 3,
  "idempotencyKey" TEXT,
  "scheduleId" UUID,
  "priority" INTEGER NOT NULL DEFAULT 0,
  "startedAt" TIMESTAMPTZ(6),
  "completedAt" TIMESTAMPTZ(6),
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdByUserId" UUID,
  CONSTRAINT "ServerJob_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ServerJob_idempotencyKey_key" ON "ServerJob"("idempotencyKey");
CREATE INDEX "ServerJob_status_createdAt_idx" ON "ServerJob"("status", "createdAt");
CREATE INDEX "ServerJob_status_availableAt_idx" ON "ServerJob"("status", "availableAt");
CREATE INDEX "ServerJob_status_leaseExpiresAt_idx" ON "ServerJob"("status", "leaseExpiresAt");
CREATE INDEX "ServerJob_jobType_idx" ON "ServerJob"("jobType");
CREATE INDEX "ServerJob_scheduleId_idx" ON "ServerJob"("scheduleId");
CREATE INDEX "ServerJob_createdByUserId_idx" ON "ServerJob"("createdByUserId");

ALTER TABLE "ServerJob"
  ADD CONSTRAINT "ServerJob_status_check" CHECK ("status" IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
  ADD CONSTRAINT "ServerJob_progressPct_check" CHECK ("progressPct" BETWEEN 0 AND 100),
  ADD CONSTRAINT "ServerJob_maxAttempts_check" CHECK ("maxAttempts" BETWEEN 1 AND 10);

ALTER TABLE "JobSchedule"
  ADD CONSTRAINT "JobSchedule_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "ServerJob"
  ADD CONSTRAINT "ServerJob_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "ServerJob_scheduleId_fkey" FOREIGN KEY ("scheduleId") REFERENCES "JobSchedule"("id") ON DELETE SET NULL ON UPDATE CASCADE;
