-- Per-repo sandbox setup: commands + env-var NAME mapping (values resolved on
-- the backend host at run time — never stored).
ALTER TABLE "project_github_integrations" ADD COLUMN "setupCommands" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "project_github_integrations" ADD COLUMN "setupEnvRefs" JSONB NOT NULL DEFAULT '{}';
