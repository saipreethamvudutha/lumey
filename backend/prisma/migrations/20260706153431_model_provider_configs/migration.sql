-- Per-org, DB-backed model provider connections (API keys sealed with AES-256-GCM).
CREATE TABLE "model_provider_configs" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "baseUrl" TEXT,
  "model" TEXT NOT NULL,
  "apiKeySealed" TEXT,
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "model_provider_configs_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "model_provider_configs_organizationId_kind_key" ON "model_provider_configs"("organizationId", "kind");
ALTER TABLE "model_provider_configs" ADD CONSTRAINT "model_provider_configs_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
