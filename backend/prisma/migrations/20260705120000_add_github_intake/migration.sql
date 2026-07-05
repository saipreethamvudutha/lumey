-- Work intake: optional auto-assignment agent for issues imported via the
-- `agent` label (competitive parity: start work from GitHub).
ALTER TABLE "project_github_integrations" ADD COLUMN "intakeAssignAgentId" TEXT;
