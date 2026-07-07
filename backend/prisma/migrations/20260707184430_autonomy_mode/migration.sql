-- Autonomy mode: how much the agent may do without a human (per task + snapshot per run).
CREATE TYPE "AutonomyMode" AS ENUM ('SUGGEST', 'DRAFT', 'EXECUTE_WITH_APPROVAL', 'EXECUTE');
ALTER TABLE "tasks" ADD COLUMN "autonomyMode" "AutonomyMode" NOT NULL DEFAULT 'EXECUTE_WITH_APPROVAL';
ALTER TABLE "agent_runs" ADD COLUMN "autonomyMode" "AutonomyMode" NOT NULL DEFAULT 'EXECUTE_WITH_APPROVAL';
