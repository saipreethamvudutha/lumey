/**
 * Run receipts — the governance record of *what a run actually did*. When a run
 * reaches a rest state (AWAITING_REVIEW or terminal) we snapshot it: identity,
 * outcome, timing, token usage, and the work it produced (steps, commits, PR,
 * checks). The snapshot is hashed into a `digest` — HMAC-SHA256 when a server
 * secret (`LUMEY_RECEIPT_SECRET`) is configured, plain SHA-256 otherwise — so any
 * later tampering with the stored snapshot is detectable on read.
 *
 * Cost is deliberately absent: the platform measures **tokens** (the honest,
 * model-agnostic unit; cost is a frontier-pricing concern the SDK derives). A
 * receipt is refreshed (upserted) each time the run rests, so it always reflects
 * the latest truth even if a run resumes after review.
 */
import crypto from 'crypto';
import { recordReceiptIssued } from '../observability/metrics';
import { withSpan } from '../observability/tracing';
import prisma from '../config/database';
import { RunStepType, type Prisma } from '@prisma/client';
import { getRunSdlc } from './runSdlc.service';
import { KEYRING_ALGO, deriveReceiptKey, getActiveSigningKey, keyForKid } from './receiptKeyring.service';
import { NotFoundError } from '../utils/errors';

/** Deterministic JSON: object keys sorted recursively, so the hash is stable. */
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(',')}}`;
}

/**
 * LEGACY digest path — receipts issued before the keyring (kid = null) were
 * hashed with the static server secret (or plain SHA-256 without one). Kept
 * verbatim so those receipts keep verifying forever; new receipts go through
 * `computeKidDigest` below.
 */
function computeLegacyDigest(content: unknown): { digest: string; algo: string } {
  const canonical = canonicalize(content);
  const secret = process.env.LUMEY_RECEIPT_SECRET;
  if (secret) {
    return { digest: crypto.createHmac('sha256', secret).update(canonical).digest('hex'), algo: 'hmac-sha256' };
  }
  return { digest: crypto.createHash('sha256').update(canonical).digest('hex'), algo: 'sha256' };
}

/** Keyring digest (PR4): HMAC-SHA256 under the kid's HKDF-derived key. */
function computeKidDigest(content: unknown, kid: string): { digest: string; algo: string } {
  const canonical = canonicalize(content);
  return {
    digest: crypto.createHmac('sha256', deriveReceiptKey(kid)).update(canonical).digest('hex'),
    algo: KEYRING_ALGO,
  };
}

/** Assemble the receipt snapshot for a run, or null if the run is gone. */
async function buildReceiptContent(runId: string): Promise<{ content: Record<string, unknown>; organizationId: string } | null> {
  const run = await prisma.agentRun.findUnique({
    where: { id: runId },
    select: {
      id: true, taskId: true, agentId: true, model: true, status: true, summary: true,
      startedAt: true, endedAt: true, inputTokens: true, outputTokens: true, totalTokens: true,
      organizationId: true, // the org whose keyring signs this receipt
    },
  });
  if (!run) return null;

  const steps = await prisma.runStep.findMany({ where: { runId }, select: { type: true } });
  const stepTypes = steps.reduce<Record<string, number>>((acc, s) => {
    acc[s.type] = (acc[s.type] ?? 0) + 1;
    return acc;
  }, {});

  const sdlc = await getRunSdlc(runId);
  const checks = {
    total: sdlc.checks.length,
    passed: sdlc.checks.filter((c) => c.status === 'COMPLETED' && c.conclusion === 'SUCCESS').length,
    failed: sdlc.checks.filter((c) => c.status === 'COMPLETED' && (c.conclusion === 'FAILURE' || c.conclusion === 'TIMED_OUT' || c.conclusion === 'ACTION_REQUIRED')).length,
  };

  const durationMs = run.startedAt && run.endedAt ? run.endedAt.getTime() - run.startedAt.getTime() : null;

  return { organizationId: run.organizationId, content: {
    version: 1,
    run: { id: run.id, taskId: run.taskId, agentId: run.agentId, model: run.model },
    outcome: { status: run.status, summary: run.summary },
    timing: { startedAt: run.startedAt?.toISOString() ?? null, endedAt: run.endedAt?.toISOString() ?? null, durationMs },
    usage: { inputTokens: run.inputTokens, outputTokens: run.outputTokens, totalTokens: run.totalTokens },
    work: {
      steps: steps.length,
      stepTypes,
      commits: sdlc.commits.length,
      pullRequest: sdlc.pullRequest
        ? { externalId: sdlc.pullRequest.externalId, number: sdlc.pullRequest.number, url: sdlc.pullRequest.url, state: sdlc.pullRequest.state }
        : null,
      checks,
    },
  } };
}

/**
 * Issue (or refresh) the receipt for a run. Upserts by runId so a run that rests,
 * resumes, and rests again always carries its latest record. No-op (null) if the
 * run no longer exists.
 */
export async function issueRunReceipt(runId: string) {
  // Observability (PR3): receipts are a trust artifact — span + counter.
  return withSpan('receipt.issue', { 'lumey.run_id': runId }, async () => {
    const built = await buildReceiptContent(runId);
    if (!built) return null;
    const { content, organizationId } = built;
    // Sign with the RUN'S ORG's current active key and stamp its kid, so a
    // later rotation never orphans this record — verification always uses the
    // key the receipt itself names.
    const key = await getActiveSigningKey(organizationId);
    const { digest, algo } = computeKidDigest(content, key.kid);
    const receipt = await prisma.runReceipt.upsert({
      where: { runId },
      create: { runId, digest, algo, kid: key.kid, content: content as Prisma.InputJsonValue },
      update: { digest, algo, kid: key.kid, content: content as Prisma.InputJsonValue, issuedAt: new Date() },
    });
    recordReceiptIssued();
    return receipt;
  });
}

/**
 * Read a run's receipt and verify its integrity by recomputing the digest over
 * the stored content. `verified: false` means the snapshot was altered after
 * issuance (or the signing secret changed). Null if no receipt exists yet.
 */
export async function getRunReceipt(runId: string) {
  const receipt = await prisma.runReceipt.findUnique({ where: { runId } });
  if (!receipt) return null;
  return { ...receipt, verified: await verifyReceiptDigest(receipt) };
}

/**
 * Recompute a receipt's digest through the path its own `kid` names: keyring
 * receipts via their HKDF-derived key (a kid this server never minted is a
 * tamper signal → false, never a 500), legacy null-kid receipts via the old
 * static-secret path.
 */
async function verifyReceiptDigest(receipt: { content: unknown; digest: string; algo: string; kid: string | null; issuedAt?: Date }): Promise<boolean> {
  if (receipt.kid) {
    try {
      await keyForKid(receipt.kid); // retired keys pass; unknown kids throw
    } catch (err) {
      if (err instanceof NotFoundError) return false;
      throw err;
    }
    const recomputed = computeKidDigest(receipt.content, receipt.kid);
    return recomputed.algo === receipt.algo && recomputed.digest === receipt.digest;
  }
  // Downgrade armor (H2): a null-kid receipt is only acceptable if it was
  // issued BEFORE the keyring existed. Once a signing key has been minted,
  // every new receipt is kid-signed — so a row with kid stripped (an attacker
  // re-hashing tampered content under the unkeyed legacy path) reads as
  // tampered, not legacy. Pre-keyring rows keep verifying unchanged.
  const firstKey = await prisma.receiptSigningKey.findFirst({ orderBy: { createdAt: 'asc' }, select: { createdAt: true } });
  if (firstKey && receipt.issuedAt && receipt.issuedAt >= firstKey.createdAt) return false;
  const recomputed = computeLegacyDigest(receipt.content);
  return recomputed.algo === receipt.algo && recomputed.digest === receipt.digest;
}

/**
 * Export a portable attestation of a run's receipt (PR4) — the document an
 * auditor takes away. Records the export in the append-only
 * `receipt_attestations` ledger and NEVER mutates the receipt itself: the
 * receipt's digest, kid, and issuedAt are exactly what was stored at issuance.
 *
 * Returns null if the run has no receipt yet. Refuses (throws) to attest a
 * receipt that fails verification — an auditor must never walk away with a
 * signed export of tampered content.
 */
export async function exportReceiptAttestation(runId: string, target: string) {
  const receipt = await prisma.runReceipt.findUnique({ where: { runId } });
  if (!receipt) return null;

  const verified = await verifyReceiptDigest(receipt);
  if (!verified) {
    throw new Error('Receipt failed integrity verification — refusing to attest tampered content');
  }
  // An unkeyed hash proves nothing to an auditor — a legacy plain-SHA-256
  // receipt must be re-issued (receipts refresh on rest) before it can be
  // attested. HMAC'd legacy receipts and kid-signed receipts both qualify.
  if (receipt.algo === 'sha256') {
    throw new Error('Receipt is unkeyed (legacy sha256) — re-issue it before attesting');
  }

  const attestation = await prisma.receiptAttestation.create({
    data: {
      runReceiptId: receipt.id,
      digest: receipt.digest,
      kid: receipt.kid ?? 'legacy',
      target,
    },
  });

  // The portable document: everything needed to re-verify offline given the
  // master secret (kid → HKDF → HMAC over the canonical content).
  return {
    format: 'lumey-receipt-attestation/v1',
    attestationId: attestation.id,
    exportedAt: attestation.exportedAt.toISOString(),
    target,
    receipt: {
      runId: receipt.runId,
      digest: receipt.digest,
      algo: receipt.algo,
      kid: receipt.kid,
      issuedAt: receipt.issuedAt.toISOString(),
      content: receipt.content,
    },
    verified: true,
  };
}

/** The export ledger for a run's receipt, newest first (audit trail read). */
export async function listReceiptAttestations(runId: string) {
  const receipt = await prisma.runReceipt.findUnique({ where: { runId }, select: { id: true } });
  if (!receipt) return [];
  return prisma.receiptAttestation.findMany({
    where: { runReceiptId: receipt.id },
    orderBy: { exportedAt: 'desc' },
  });
}
