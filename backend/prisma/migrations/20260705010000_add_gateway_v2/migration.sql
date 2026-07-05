-- PR6 · AI Gateway 2.0: org routing policies + the model-request flight recorder.
--
--  * model_route_policies — which runs go to which model tiers, with fallback
--    and budget rules (JSON shapes owned by routingPolicy.ts / gatewayBudget).
--  * model_request_logs — one row per inference: provider, model, outcome,
--    the explainable route decision, latency, tokens, and estimated cost in
--    USD MICROS (integer math; NULL = pricing unknown, never guessed).

-- CreateTable
CREATE TABLE "model_route_policies" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "matchRules" JSONB NOT NULL,
    "orderedTargets" JSONB NOT NULL,
    "fallbackRules" JSONB NOT NULL,
    "budgetRules" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "model_route_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "model_request_logs" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "runId" TEXT,
    "providerKind" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "routeDecision" JSONB NOT NULL,
    "latencyMs" INTEGER,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "estimatedCostUsdMicros" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "model_request_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "model_route_policies_organizationId_enabled_idx" ON "model_route_policies"("organizationId", "enabled");
CREATE INDEX "model_request_logs_organizationId_createdAt_idx" ON "model_request_logs"("organizationId", "createdAt");
CREATE INDEX "model_request_logs_runId_idx" ON "model_request_logs"("runId");

-- AddForeignKey
ALTER TABLE "model_route_policies" ADD CONSTRAINT "model_route_policies_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "model_request_logs" ADD CONSTRAINT "model_request_logs_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
