-- Autonomy-grant audit — append-only record of who set/changed a task's autonomy.
CREATE TABLE "autonomy_grants" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "changedById" TEXT,
    "fromMode" "AutonomyMode",
    "toMode" "AutonomyMode" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "autonomy_grants_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "autonomy_grants_taskId_createdAt_idx" ON "autonomy_grants"("taskId", "createdAt");
ALTER TABLE "autonomy_grants" ADD CONSTRAINT "autonomy_grants_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "autonomy_grants" ADD CONSTRAINT "autonomy_grants_changedById_fkey" FOREIGN KEY ("changedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
