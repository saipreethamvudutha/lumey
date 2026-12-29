-- When the agent stopped working, as opposed to when a person accepted or closed the result.
ALTER TABLE "agent_runs" ADD COLUMN "workEndedAt" TIMESTAMP(3);
UPDATE "agent_runs" SET "workEndedAt" = COALESCE("endedAt", CASE WHEN "status" = 'AWAITING_REVIEW' THEN "updatedAt" END);
CREATE INDEX "agent_runs_workEndedAt_idx" ON "agent_runs"("workEndedAt");
