-- CreateEnum
CREATE TYPE "AlertChannelKind" AS ENUM ('EMAIL', 'SLACK');

-- CreateEnum
CREATE TYPE "AlertDeliveryStatus" AS ENUM ('PENDING', 'SENT', 'SKIPPED', 'FAILED');

-- CreateEnum
CREATE TYPE "SkillSuggestionStatus" AS ENUM ('PENDING', 'APPROVED', 'DISMISSED');

-- CreateEnum
CREATE TYPE "GatewayLimitScope" AS ENUM ('ORGANIZATION', 'PROJECT', 'TEAM', 'PERSON', 'AGENT');

-- AlterEnum
ALTER TYPE "MissionStatus" ADD VALUE 'TAKEN_OVER';

-- DropIndex
DROP INDEX "model_provider_configs_organizationId_kind_key";

-- AlterTable
ALTER TABLE "missions" ADD COLUMN     "takeover" JSONB;

-- AlterTable
ALTER TABLE "model_provider_configs" ADD COLUMN     "backup" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "label" TEXT,
ADD COLUMN     "priceCachedPerMTok" INTEGER,
ADD COLUMN     "priceInputPerMTok" INTEGER,
ADD COLUMN     "priceOutputPerMTok" INTEGER,
ADD COLUMN     "slot" TEXT;

-- AlterTable
ALTER TABLE "model_request_logs" ADD COLUMN     "agentId" TEXT,
ADD COLUMN     "connection" TEXT,
ADD COLUMN     "projectId" TEXT,
ADD COLUMN     "requestedById" TEXT,
ADD COLUMN     "teamId" TEXT;

-- AlterTable
ALTER TABLE "notifications" ADD COLUMN     "runId" TEXT;

-- What exists is the main connection of its tier.
UPDATE "model_provider_configs" SET "slot" = "kind";
ALTER TABLE "model_provider_configs" ALTER COLUMN "slot" SET NOT NULL;

-- Say who earlier requests were for, so limits see the whole month.
UPDATE "model_request_logs" l
SET "agentId" = r."agentId", "projectId" = t."projectId", "requestedById" = r."requestedById", "teamId" = m."teamId"
FROM "agent_runs" r
JOIN "tasks" t ON t."id" = r."taskId"
LEFT JOIN "mission_steps" s ON s."id" = r."missionStepId"
LEFT JOIN "missions" m ON m."id" = s."missionId"
WHERE l."runId" = r."id";

-- CreateTable
CREATE TABLE "alert_channels" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "kind" "AlertChannelKind" NOT NULL,
    "config" JSONB NOT NULL DEFAULT '{}',
    "secretSealed" TEXT,
    "appTokenSealed" TEXT,
    "includeDetails" BOOLEAN NOT NULL DEFAULT false,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "alert_channels_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "alert_preferences" (
    "userId" TEXT NOT NULL,
    "email" BOOLEAN NOT NULL DEFAULT false,
    "slack" BOOLEAN NOT NULL DEFAULT false,
    "slackUserId" TEXT,
    "types" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "afterMinutes" INTEGER NOT NULL DEFAULT 2,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "alert_preferences_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "alert_deliveries" (
    "id" TEXT NOT NULL,
    "notificationId" TEXT NOT NULL,
    "channel" "AlertChannelKind" NOT NULL,
    "status" "AlertDeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "sendAfter" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "note" TEXT,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "alert_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_corrections" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "link" TEXT,
    "missionId" TEXT,
    "taskId" TEXT,
    "consideredAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "suggestionId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_corrections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "skill_suggestions" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "status" "SkillSuggestionStatus" NOT NULL DEFAULT 'PENDING',
    "name" TEXT NOT NULL,
    "persona" TEXT NOT NULL,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "skillId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "skill_suggestions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gateway_limits" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "scope" "GatewayLimitScope" NOT NULL,
    "scopeId" TEXT NOT NULL,
    "monthlyUsdMicros" BIGINT,
    "monthlyTokens" BIGINT,
    "requestsPerMinute" INTEGER,
    "tokensPerMinute" INTEGER,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "warnedMonth" TEXT,
    "warnedPercent" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "gateway_limits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gateway_limit_minutes" (
    "limitId" TEXT NOT NULL,
    "minute" TIMESTAMP(3) NOT NULL,
    "requests" INTEGER NOT NULL DEFAULT 0,
    "tokens" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "gateway_limit_minutes_pkey" PRIMARY KEY ("limitId","minute")
);

-- CreateTable
CREATE TABLE "mission_line_comments" (
    "id" TEXT NOT NULL,
    "missionId" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "line" INTEGER NOT NULL,
    "oldSide" BOOLEAN NOT NULL DEFAULT false,
    "quote" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "stepKey" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mission_line_comments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "alert_channels_organizationId_kind_key" ON "alert_channels"("organizationId", "kind");

-- CreateIndex
CREATE INDEX "alert_preferences_slackUserId_idx" ON "alert_preferences"("slackUserId");

-- CreateIndex
CREATE INDEX "alert_deliveries_status_sendAfter_idx" ON "alert_deliveries"("status", "sendAfter");

-- CreateIndex
CREATE UNIQUE INDEX "alert_deliveries_notificationId_channel_key" ON "alert_deliveries"("notificationId", "channel");

-- CreateIndex
CREATE INDEX "agent_corrections_consideredAt_createdAt_idx" ON "agent_corrections"("consideredAt", "createdAt");

-- CreateIndex
CREATE INDEX "agent_corrections_agentId_createdAt_idx" ON "agent_corrections"("agentId", "createdAt");

-- CreateIndex
CREATE INDEX "skill_suggestions_organizationId_status_idx" ON "skill_suggestions"("organizationId", "status");

-- CreateIndex
CREATE INDEX "skill_suggestions_agentId_status_idx" ON "skill_suggestions"("agentId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "gateway_limits_organizationId_scope_scopeId_key" ON "gateway_limits"("organizationId", "scope", "scopeId");

-- CreateIndex
CREATE INDEX "gateway_limit_minutes_minute_idx" ON "gateway_limit_minutes"("minute");

-- CreateIndex
CREATE INDEX "mission_line_comments_missionId_createdAt_idx" ON "mission_line_comments"("missionId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "model_provider_configs_organizationId_slot_key" ON "model_provider_configs"("organizationId", "slot");

-- CreateIndex
CREATE INDEX "model_request_logs_agentId_createdAt_idx" ON "model_request_logs"("agentId", "createdAt");

-- CreateIndex
CREATE INDEX "model_request_logs_projectId_createdAt_idx" ON "model_request_logs"("projectId", "createdAt");

-- CreateIndex
CREATE INDEX "model_request_logs_requestedById_createdAt_idx" ON "model_request_logs"("requestedById", "createdAt");

-- AddForeignKey
ALTER TABLE "alert_channels" ADD CONSTRAINT "alert_channels_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alert_preferences" ADD CONSTRAINT "alert_preferences_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alert_deliveries" ADD CONSTRAINT "alert_deliveries_notificationId_fkey" FOREIGN KEY ("notificationId") REFERENCES "notifications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_corrections" ADD CONSTRAINT "agent_corrections_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_corrections" ADD CONSTRAINT "agent_corrections_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_corrections" ADD CONSTRAINT "agent_corrections_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_corrections" ADD CONSTRAINT "agent_corrections_suggestionId_fkey" FOREIGN KEY ("suggestionId") REFERENCES "skill_suggestions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "skill_suggestions" ADD CONSTRAINT "skill_suggestions_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "skill_suggestions" ADD CONSTRAINT "skill_suggestions_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gateway_limits" ADD CONSTRAINT "gateway_limits_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gateway_limit_minutes" ADD CONSTRAINT "gateway_limit_minutes_limitId_fkey" FOREIGN KEY ("limitId") REFERENCES "gateway_limits"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mission_line_comments" ADD CONSTRAINT "mission_line_comments_missionId_fkey" FOREIGN KEY ("missionId") REFERENCES "missions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mission_line_comments" ADD CONSTRAINT "mission_line_comments_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

