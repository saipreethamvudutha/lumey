-- Dual ownership: the human accountable for a task (the "driver"), distinct from
-- the executor (assigneeId, which may be an agent).
ALTER TABLE "tasks" ADD COLUMN "driverId" TEXT;
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_driverId_fkey" FOREIGN KEY ("driverId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "tasks_projectId_driverId_idx" ON "tasks"("projectId", "driverId");
