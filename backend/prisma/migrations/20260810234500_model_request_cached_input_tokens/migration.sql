-- Prompt-caching accounting (Phase 1). Additive and nullable: existing rows
-- keep NULL, which reads as "the provider reported no cache detail" — the
-- honest value for requests made before this column existed. Distinct from 0,
-- which means the provider reported a cache miss.
--
-- Hand-written rather than generated: `prisma migrate dev` diffs the WHOLE
-- schema, and schema.prisma has pre-existing drift (users.onboardingRequired
-- exists in the database with data but is absent from the schema), so a
-- generated migration would have carried a destructive DROP alongside this.
ALTER TABLE "model_request_logs" ADD COLUMN "cachedInputTokens" INTEGER;
