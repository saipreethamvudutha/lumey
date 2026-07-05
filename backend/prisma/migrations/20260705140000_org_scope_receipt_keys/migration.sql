-- Per-org receipt keyring: scope keys to the org whose receipts they sign.
-- Existing keys backfill to the default org so live deployments keep signing
-- without a beat; derivation (HKDF over the globally-unique kid) is unchanged,
-- so every historical receipt keeps verifying.
ALTER TABLE "receipt_signing_keys" ADD COLUMN "organizationId" TEXT;
UPDATE "receipt_signing_keys" SET "organizationId" = (SELECT id FROM "organizations" WHERE slug = 'exargen' LIMIT 1);
CREATE INDEX "receipt_signing_keys_organizationId_status_idx" ON "receipt_signing_keys"("organizationId", "status");
