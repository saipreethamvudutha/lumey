-- Sub-agent (delegate) worker budgets on the agent policy — null = runtime defaults.
ALTER TABLE "agent_policies" ADD COLUMN "subAgentMaxTokens" INTEGER;
ALTER TABLE "agent_policies" ADD COLUMN "subAgentMaxSteps" INTEGER;
