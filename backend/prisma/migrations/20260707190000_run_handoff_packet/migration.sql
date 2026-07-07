-- Handoff packet: the structured "what a reviewer needs to know" an agent leaves
-- when it hands a run back to a human. Synthesised from the run's transcript.
CREATE TABLE "run_handoffs" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "whatChanged" TEXT NOT NULL,
    "unsure" TEXT[],
    "needs" TEXT[],
    "nextAction" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "run_handoffs_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "run_handoffs_runId_key" ON "run_handoffs"("runId");
ALTER TABLE "run_handoffs" ADD CONSTRAINT "run_handoffs_runId_fkey" FOREIGN KEY ("runId") REFERENCES "agent_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
