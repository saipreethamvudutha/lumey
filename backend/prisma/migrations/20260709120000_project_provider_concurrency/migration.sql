-- Fair-share scheduling: per-project run cap + provider admission cap.
ALTER TABLE "projects" ADD COLUMN "maxConcurrentRuns" INTEGER;
ALTER TABLE "model_provider_configs" ADD COLUMN "maxConcurrentRequests" INTEGER;

-- Denormalize the run's project (like organizationId) so the claim query can
-- enforce the per-project cap and least-loaded-first ordering without joining
-- tasks on the hot path. Nullable + backfilled from existing rows via the task.
ALTER TABLE "agent_runs" ADD COLUMN "projectId" TEXT;

UPDATE "agent_runs" r
SET "projectId" = t."projectId"
FROM "tasks" t
WHERE t."id" = r."taskId" AND r."projectId" IS NULL;

ALTER TABLE "agent_runs"
  ADD CONSTRAINT "agent_runs_projectId_fkey"
  FOREIGN KEY ("projectId") REFERENCES "projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "agent_runs_projectId_status_idx" ON "agent_runs"("projectId", "status");
