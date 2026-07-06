-- Queue scheduling: run priority + per-org concurrency cap.
ALTER TABLE "agent_runs" ADD COLUMN "priority" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "organizations" ADD COLUMN "maxConcurrentRuns" INTEGER;
CREATE INDEX "agent_runs_status_priority_createdAt_idx" ON "agent_runs"("status", "priority", "createdAt");
