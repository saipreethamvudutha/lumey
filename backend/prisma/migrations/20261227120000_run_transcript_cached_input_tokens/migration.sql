-- Part of a run's input tokens that the model server reused from its cache. The run
-- budget leaves them out, so a resumed run must remember how many there were.
ALTER TABLE "run_transcripts" ADD COLUMN "cachedInputTokens" INTEGER NOT NULL DEFAULT 0;
