-- CreateTable
CREATE TABLE "run_transcripts" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "messages" JSONB NOT NULL,
    "turns" INTEGER NOT NULL DEFAULT 0,
    "revisions" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "totalTokens" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "run_transcripts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "run_transcripts_runId_key" ON "run_transcripts"("runId");

-- AddForeignKey
ALTER TABLE "run_transcripts" ADD CONSTRAINT "run_transcripts_runId_fkey" FOREIGN KEY ("runId") REFERENCES "agent_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

