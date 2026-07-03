-- Durable queue lease: a QUEUED run is drained by a background worker pool that
-- claims it under a bounded, renewable lease. A lapsed lease = a dead worker, so
-- the run is reclaimable. See model AgentRun.

-- AlterTable
ALTER TABLE "agent_runs" ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "claimedAt" TIMESTAMP(3),
ADD COLUMN     "claimedBy" TEXT,
ADD COLUMN     "leaseExpiresAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "agent_runs_status_leaseExpiresAt_idx" ON "agent_runs"("status", "leaseExpiresAt");
