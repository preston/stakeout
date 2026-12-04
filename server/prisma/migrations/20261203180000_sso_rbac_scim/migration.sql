-- Optional SSO identity, SCIM provisioning, and group/role RBAC.
ALTER TABLE "User" ALTER COLUMN "passwordHash" DROP NOT NULL;

ALTER TABLE "User"
  ADD COLUMN "email" TEXT,
  ADD COLUMN "ssoIssuer" TEXT,
  ADD COLUMN "ssoSubject" TEXT,
  ADD COLUMN "scimExternalId" TEXT,
  ADD COLUMN "scimManaged" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "scimResourceId" UUID NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN "scimUsername" TEXT,
  ADD COLUMN "scimDeletedAt" TIMESTAMPTZ(6);

CREATE UNIQUE INDEX "User_email_key" ON "User"("email");
CREATE UNIQUE INDEX "User_scimExternalId_key" ON "User"("scimExternalId");
CREATE UNIQUE INDEX "User_scimResourceId_key" ON "User"("scimResourceId");
CREATE UNIQUE INDEX "User_ssoIssuer_ssoSubject_key" ON "User"("ssoIssuer", "ssoSubject");
CREATE INDEX "User_isActive_idx" ON "User"("isActive");

ALTER TABLE "Session"
  ADD COLUMN "authMethod" TEXT NOT NULL DEFAULT 'local',
  ADD COLUMN "idToken" TEXT;

ALTER TABLE "Session"
  ADD CONSTRAINT "Session_authMethod_check" CHECK ("authMethod" IN ('local', 'sso'));

CREATE TABLE "Role" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "name" TEXT NOT NULL,
  "description" TEXT,
  "permissionSystemManage" BOOLEAN NOT NULL DEFAULT false,
  "permissionProfileManage" BOOLEAN NOT NULL DEFAULT false,
  "permissionDashboardManage" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Role_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Role_name_key" ON "Role"("name");

CREATE TABLE "AccessGroup" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "name" TEXT NOT NULL,
  "description" TEXT,
  "scimExternalId" TEXT,
  "scimManaged" BOOLEAN NOT NULL DEFAULT false,
  "scimResourceId" UUID NOT NULL DEFAULT gen_random_uuid(),
  "scimDeletedAt" TIMESTAMPTZ(6),
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AccessGroup_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AccessGroup_name_key" ON "AccessGroup"("name");
CREATE UNIQUE INDEX "AccessGroup_scimExternalId_key" ON "AccessGroup"("scimExternalId");
CREATE UNIQUE INDEX "AccessGroup_scimResourceId_key" ON "AccessGroup"("scimResourceId");
CREATE INDEX "AccessGroup_isActive_idx" ON "AccessGroup"("isActive");

CREATE TABLE "GroupMember" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "accessGroupId" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "removedAt" TIMESTAMPTZ(6),
  CONSTRAINT "GroupMember_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "GroupMember_accessGroupId_userId_key" ON "GroupMember"("accessGroupId", "userId");
CREATE INDEX "GroupMember_userId_idx" ON "GroupMember"("userId");

CREATE TABLE "RoleAssignment" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "roleId" UUID NOT NULL,
  "assignedUserId" UUID,
  "assignedGroupId" UUID,
  CONSTRAINT "RoleAssignment_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "RoleAssignment_roleId_idx" ON "RoleAssignment"("roleId");
CREATE INDEX "RoleAssignment_assignedUserId_idx" ON "RoleAssignment"("assignedUserId");
CREATE INDEX "RoleAssignment_assignedGroupId_idx" ON "RoleAssignment"("assignedGroupId");

ALTER TABLE "RoleAssignment"
  ADD CONSTRAINT "RoleAssignment_target_check"
  CHECK ((CASE WHEN "assignedUserId" IS NULL THEN 0 ELSE 1 END) + (CASE WHEN "assignedGroupId" IS NULL THEN 0 ELSE 1 END) = 1);

ALTER TABLE "GroupMember"
  ADD CONSTRAINT "GroupMember_accessGroupId_fkey" FOREIGN KEY ("accessGroupId") REFERENCES "AccessGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "GroupMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "RoleAssignment"
  ADD CONSTRAINT "RoleAssignment_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "Role"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "RoleAssignment_assignedUserId_fkey" FOREIGN KEY ("assignedUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "RoleAssignment_assignedGroupId_fkey" FOREIGN KEY ("assignedGroupId") REFERENCES "AccessGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

INSERT INTO "Role" ("id", "name", "description", "permissionSystemManage", "permissionProfileManage", "permissionDashboardManage", "createdAt", "updatedAt")
VALUES
  ('00000000-0000-4000-8000-000000000001', 'Administrator', 'Full access to Stakeout.', true, true, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('00000000-0000-4000-8000-000000000002', 'Operator', 'Manage dashboards, services, and a personal profile.', false, true, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
  ('00000000-0000-4000-8000-000000000003', 'Viewer', 'View private dashboards and manage a personal profile.', false, true, false, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);

INSERT INTO "AccessGroup" ("id", "name", "description", "scimManaged", "isActive", "createdAt", "updatedAt")
VALUES ('00000000-0000-4000-8000-000000000010', 'Administrators', 'Local administrators.', false, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);

INSERT INTO "RoleAssignment" ("id", "roleId", "assignedGroupId")
VALUES ('00000000-0000-4000-8000-000000000011', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000010');

-- Existing installs keep working: every user without a direct role becomes an administrator.
INSERT INTO "RoleAssignment" ("id", "roleId", "assignedUserId")
SELECT gen_random_uuid(), '00000000-0000-4000-8000-000000000001', u."id"
FROM "User" u
WHERE NOT EXISTS (SELECT 1 FROM "RoleAssignment" ra WHERE ra."assignedUserId" = u."id");
