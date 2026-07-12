-- Durable per-run quota for the agent `create_task` tool. Incremented on each
-- successful agent-filed follow-up so the cap survives pause/resume/restart —
-- the tool reseeds its in-memory counter from this on every (re)dispatch.
ALTER TABLE "agent_runs" ADD COLUMN "agentTasksFiled" INTEGER NOT NULL DEFAULT 0;
