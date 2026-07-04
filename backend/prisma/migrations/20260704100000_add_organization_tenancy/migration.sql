-- ─── PR1: Organization / tenant foundation ────────────────────────────────
-- Adds the outer tenant boundary (Organization + DB-backed entitlements + the
-- enterprise identity plane shape), then backfills every existing row into a
-- default "exargen" org so existing deployments upgrade with zero manual steps
-- and zero broken logins.
--
-- Order matters: create tables → seed default org → add nullable columns →
-- backfill → tighten to NOT NULL → foreign keys + indexes.

-- CreateEnum
CREATE TYPE "OrganizationStatus" AS ENUM ('ACTIVE', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "IdentityProviderType" AS ENUM ('OIDC', 'SAML');

-- CreateTable
CREATE TABLE "organizations" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "status" "OrganizationStatus" NOT NULL DEFAULT 'ACTIVE',
    "settings" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "organizations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "organization_entitlements" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "moduleKey" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "organization_entitlements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "identity_providers" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "type" "IdentityProviderType" NOT NULL,
    "name" TEXT NOT NULL,
    "issuer" TEXT,
    "discoveryUrl" TEXT,
    "clientId" TEXT,
    "clientSecretRef" TEXT,
    "ssoEntryPoint" TEXT,
    "certificatePem" TEXT,
    "domains" TEXT[],
    "jitProvisioning" BOOLEAN NOT NULL DEFAULT true,
    "roleMapping" JSONB NOT NULL DEFAULT '{}',
    "isEnabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "identity_providers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth_identities" (
    "id" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "externalSubject" TEXT NOT NULL,
    "externalEmail" TEXT,
    "lastLoginAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "auth_identities_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "organizations_slug_key" ON "organizations"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "organization_entitlements_organizationId_moduleKey_key" ON "organization_entitlements"("organizationId", "moduleKey");

-- CreateIndex
CREATE UNIQUE INDEX "auth_identities_providerId_externalSubject_key" ON "auth_identities"("providerId", "externalSubject");

-- CreateIndex
CREATE INDEX "auth_identities_userId_idx" ON "auth_identities"("userId");

-- AddForeignKey
ALTER TABLE "organization_entitlements" ADD CONSTRAINT "organization_entitlements_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "identity_providers" ADD CONSTRAINT "identity_providers_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auth_identities" ADD CONSTRAINT "auth_identities_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "identity_providers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auth_identities" ADD CONSTRAINT "auth_identities_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ─── Backfill: the default Exargen organization ───
-- Idempotent by slug; gen_random_uuid() is core Postgres 13+.
INSERT INTO "organizations" ("id", "name", "slug", "updatedAt")
SELECT gen_random_uuid()::text, 'Exargen', 'exargen', CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM "organizations" WHERE "slug" = 'exargen');

-- ─── organizationId on core models: add nullable → backfill → NOT NULL ───

-- users
ALTER TABLE "users" ADD COLUMN "organizationId" TEXT;
UPDATE "users" SET "organizationId" = (SELECT "id" FROM "organizations" WHERE "slug" = 'exargen') WHERE "organizationId" IS NULL;
ALTER TABLE "users" ALTER COLUMN "organizationId" SET NOT NULL;
ALTER TABLE "users" ADD CONSTRAINT "users_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "users_organizationId_idx" ON "users"("organizationId");

-- projects
ALTER TABLE "projects" ADD COLUMN "organizationId" TEXT;
UPDATE "projects" SET "organizationId" = (SELECT "id" FROM "organizations" WHERE "slug" = 'exargen') WHERE "organizationId" IS NULL;
ALTER TABLE "projects" ALTER COLUMN "organizationId" SET NOT NULL;
ALTER TABLE "projects" ADD CONSTRAINT "projects_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "projects_organizationId_idx" ON "projects"("organizationId");

-- refresh_tokens (denormalized from the owning user)
ALTER TABLE "refresh_tokens" ADD COLUMN "organizationId" TEXT;
UPDATE "refresh_tokens" rt SET "organizationId" = u."organizationId" FROM "users" u WHERE rt."userId" = u."id" AND rt."organizationId" IS NULL;
ALTER TABLE "refresh_tokens" ALTER COLUMN "organizationId" SET NOT NULL;
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "refresh_tokens_organizationId_idx" ON "refresh_tokens"("organizationId");

-- activities (denormalized from the acting user)
ALTER TABLE "activities" ADD COLUMN "organizationId" TEXT;
UPDATE "activities" a SET "organizationId" = u."organizationId" FROM "users" u WHERE a."userId" = u."id" AND a."organizationId" IS NULL;
ALTER TABLE "activities" ALTER COLUMN "organizationId" SET NOT NULL;
ALTER TABLE "activities" ADD CONSTRAINT "activities_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "activities_organizationId_idx" ON "activities"("organizationId");

-- idempotency_keys (denormalized from the calling user)
ALTER TABLE "idempotency_keys" ADD COLUMN "organizationId" TEXT;
UPDATE "idempotency_keys" ik SET "organizationId" = u."organizationId" FROM "users" u WHERE ik."userId" = u."id" AND ik."organizationId" IS NULL;
ALTER TABLE "idempotency_keys" ALTER COLUMN "organizationId" SET NOT NULL;
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "idempotency_keys_organizationId_idx" ON "idempotency_keys"("organizationId");

-- agent_runs (denormalized from the task's project)
ALTER TABLE "agent_runs" ADD COLUMN "organizationId" TEXT;
UPDATE "agent_runs" ar SET "organizationId" = p."organizationId"
  FROM "tasks" t JOIN "projects" p ON t."projectId" = p."id"
  WHERE ar."taskId" = t."id" AND ar."organizationId" IS NULL;
-- Safety net for orphaned runs (shouldn't exist; FK guards the task):
UPDATE "agent_runs" SET "organizationId" = (SELECT "id" FROM "organizations" WHERE "slug" = 'exargen') WHERE "organizationId" IS NULL;
ALTER TABLE "agent_runs" ALTER COLUMN "organizationId" SET NOT NULL;
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "agent_runs_organizationId_idx" ON "agent_runs"("organizationId");
