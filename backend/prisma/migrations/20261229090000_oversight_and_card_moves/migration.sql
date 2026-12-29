-- CreateEnum
CREATE TYPE "CardMoveSource" AS ENUM ('BOARD', 'FORM', 'BULK', 'REVIEW', 'DAILY_UPDATE', 'GITHUB', 'RUN', 'MISSION', 'AGENT_TOOL');

-- DropIndex
DROP INDEX "agent_runs_agentId_idx";

-- AlterTable
ALTER TABLE "agent_policies" ADD COLUMN     "autonomous" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "canMoveCards" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "maxDailyTokens" INTEGER,
ADD COLUMN     "modelTier" TEXT;

-- AlterTable
ALTER TABLE "agent_profiles" ADD COLUMN     "ownerId" TEXT;

-- AlterTable
ALTER TABLE "agent_runs" ADD COLUMN     "autonomous" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "requestedById" TEXT,
ADD COLUMN     "skillsUsed" JSONB;

-- AlterTable
ALTER TABLE "agent_skills" ADD COLUMN     "createdById" TEXT,
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "missions" ADD COLUMN     "model" TEXT,
ADD COLUMN     "modelTier" TEXT;

-- AlterTable
ALTER TABLE "run_steps" ADD COLUMN     "durationMs" INTEGER,
ADD COLUMN     "ok" BOOLEAN,
ADD COLUMN     "tool" TEXT;

-- AlterTable
ALTER TABLE "task_status_history" ADD COLUMN     "actorType" "UserType" NOT NULL DEFAULT 'HUMAN',
ADD COLUMN     "missionId" TEXT,
ADD COLUMN     "overseerId" TEXT,
ADD COLUMN     "reason" TEXT,
ADD COLUMN     "runId" TEXT,
ADD COLUMN     "source" "CardMoveSource";

-- CreateTable
CREATE TABLE "agent_skill_versions" (
    "id" TEXT NOT NULL,
    "skillId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "snapshot" JSONB NOT NULL,
    "changedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_skill_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_skill_assignments" (
    "agentId" TEXT NOT NULL,
    "skillId" TEXT NOT NULL,
    "addedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_skill_assignments_pkey" PRIMARY KEY ("agentId","skillId")
);

-- CreateIndex
CREATE UNIQUE INDEX "agent_skill_versions_skillId_version_key" ON "agent_skill_versions"("skillId", "version");

-- CreateIndex
CREATE INDEX "agent_skill_assignments_skillId_idx" ON "agent_skill_assignments"("skillId");

-- CreateIndex
CREATE INDEX "agent_profiles_ownerId_idx" ON "agent_profiles"("ownerId");

-- CreateIndex
CREATE INDEX "agent_runs_agentId_createdAt_idx" ON "agent_runs"("agentId", "createdAt");

-- CreateIndex
CREATE INDEX "task_status_history_runId_idx" ON "task_status_history"("runId");

-- AddForeignKey
ALTER TABLE "agent_skills" ADD CONSTRAINT "agent_skills_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_skill_versions" ADD CONSTRAINT "agent_skill_versions_skillId_fkey" FOREIGN KEY ("skillId") REFERENCES "agent_skills"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_skill_assignments" ADD CONSTRAINT "agent_skill_assignments_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_skill_assignments" ADD CONSTRAINT "agent_skill_assignments_skillId_fkey" FOREIGN KEY ("skillId") REFERENCES "agent_skills"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_profiles" ADD CONSTRAINT "agent_profiles_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Backfill: who moved each past card, as far as the accounts still say.
UPDATE "task_status_history" h SET "actorType" = u."userType" FROM "users" u WHERE u."id" = h."changedBy" AND u."userType" <> 'HUMAN';

-- Backfill: every skill's current words become its first version.
INSERT INTO "agent_skill_versions" ("id", "skillId", "version", "snapshot")
SELECT gen_random_uuid()::text, s."id", 1,
       jsonb_build_object('name', s."name", 'description', s."description", 'persona', s."persona", 'allowedTools', s."allowedTools", 'model', s."model", 'enabled', s."enabled")
FROM "agent_skills" s;

-- The record of card moves is written once. Rows go only when their card does.
CREATE FUNCTION "refuse_card_move_edit"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'task_status_history is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "task_status_history_append_only" BEFORE UPDATE ON "task_status_history"
FOR EACH ROW EXECUTE FUNCTION "refuse_card_move_edit"();
