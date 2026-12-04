BEGIN;

-- Follow the same Service-before-delivery lock order as monitoring commits.
-- Existing incident IDs belong to live events/captures and must not be replaced.
WITH legacy_incidents AS MATERIALIZED (
  SELECT id, gen_random_uuid() AS incident_id
  FROM "Service"
  WHERE "alertActive" AND "alertIncidentId" IS NULL
  ORDER BY id FOR UPDATE
)
UPDATE "Service" AS service
SET "alertIncidentId" = legacy.incident_id,
    "failureScreenshotRequestedIncidentId" = legacy.incident_id
FROM legacy_incidents AS legacy
WHERE service.id = legacy.id;

-- A running delivery has no next attempt until the current attempt finishes.
ALTER TABLE "AlertDelivery" ALTER COLUMN "nextAttemptAt" DROP NOT NULL;
ALTER TABLE "AlertDelivery" DROP CONSTRAINT "AlertDelivery_status_check";
ALTER TABLE "AlertDelivery" ADD CONSTRAINT "AlertDelivery_status_check"
  CHECK (status IN ('pending','running','delivered','expired','cancelled','failed'));

COMMIT;
