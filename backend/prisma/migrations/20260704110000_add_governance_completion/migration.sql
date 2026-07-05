-- PR4 · Governance completion: policy version history, receipt signing keyring,
-- attestation exports, and a `kid` stamp on receipts.
--
-- Design notes:
--  * receipt_signing_keys holds key METADATA only (kid, status, timestamps) —
--    the HMAC secret for a kid is derived at runtime via HKDF over the server
--    master secret, so the database never contains signing material.
--  * run_receipts.kid is nullable: receipts issued before the keyring existed
--    keep NULL and continue to verify through the legacy static-secret path.
--  * receipt_attestations is append-only — exports INSERT here and never
--    mutate the receipt row.

-- CreateEnum
CREATE TYPE "ReceiptKeyStatus" AS ENUM ('ACTIVE', 'RETIRED');

-- AlterTable: stamp receipts with the signing key that produced their digest
ALTER TABLE "run_receipts" ADD COLUMN "kid" TEXT;

-- CreateTable: immutable per-change snapshots of agent policies
CREATE TABLE "agent_policy_versions" (
    "id" TEXT NOT NULL,
    "agentPolicyId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "snapshot" JSONB NOT NULL,
    "changedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_policy_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable: receipt signing key metadata (never key material)
CREATE TABLE "receipt_signing_keys" (
    "id" TEXT NOT NULL,
    "kid" TEXT NOT NULL,
    "status" "ReceiptKeyStatus" NOT NULL DEFAULT 'ACTIVE',
    "algorithm" TEXT NOT NULL DEFAULT 'hmac-sha256-hkdf',
    "publicJwk" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "activatedAt" TIMESTAMP(3),
    "retiredAt" TIMESTAMP(3),

    CONSTRAINT "receipt_signing_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable: append-only attestation export ledger
CREATE TABLE "receipt_attestations" (
    "id" TEXT NOT NULL,
    "runReceiptId" TEXT NOT NULL,
    "digest" TEXT NOT NULL,
    "kid" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "exportedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "receipt_attestations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "agent_policy_versions_agentPolicyId_version_key" ON "agent_policy_versions"("agentPolicyId", "version");
CREATE UNIQUE INDEX "receipt_signing_keys_kid_key" ON "receipt_signing_keys"("kid");
CREATE INDEX "receipt_attestations_runReceiptId_idx" ON "receipt_attestations"("runReceiptId");

-- AddForeignKey
ALTER TABLE "agent_policy_versions" ADD CONSTRAINT "agent_policy_versions_agentPolicyId_fkey" FOREIGN KEY ("agentPolicyId") REFERENCES "agent_policies"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "receipt_attestations" ADD CONSTRAINT "receipt_attestations_runReceiptId_fkey" FOREIGN KEY ("runReceiptId") REFERENCES "run_receipts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
