import { useState } from 'react';
import { ShieldCheck, ShieldAlert, Copy, Check, GitPullRequest, FileDown } from 'lucide-react';
import { useRunReceipt } from '@/hooks/useAgentRuns';
import { exportReceiptAttestation, type RunReceipt } from '@/api/agentRuns';
import { formatRelative } from '@/lib/formatters';
import { cn } from '@/lib/cn';

/**
 * The run receipt — a tamper-evident governance record of what the run did. It
 * reads like a certificate: the integrity badge (the server recomputes the
 * digest over the stored snapshot, so "Verified" means it hasn't been altered),
 * the key facts (model, outcome, tokens, work), and the digest itself. Renders
 * only once the run has come to rest and a receipt exists.
 */
export function RunReceiptPanel({ taskId, runId, enabled }: { taskId: string; runId: string; enabled: boolean }) {
  const { data: receipt } = useRunReceipt(taskId, runId, { enabled });
  if (!receipt) return null;
  return <ReceiptCard taskId={taskId} receipt={receipt} />;
}

function ReceiptCard({ taskId, receipt }: { taskId: string; receipt: RunReceipt }) {
  const [copied, setCopied] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState('');
  const { content, verified, digest, algo } = receipt;

  // Attestation export (PR4): fetch the portable signed document (the server
  // appends to its immutable export ledger) and hand it to the user as JSON.
  const exportAttestation = async () => {
    setExporting(true);
    setExportError('');
    try {
      const doc = await exportReceiptAttestation(taskId, receipt.runId);
      const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `lumey-receipt-${receipt.runId.slice(0, 8)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e: any) {
      setExportError(e.response?.data?.error?.message || 'Attestation export failed');
    } finally {
      setExporting(false);
    }
  };
  const { usage, work } = content;

  const copy = () => {
    void navigator.clipboard?.writeText(digest).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  };

  return (
    <div className="mt-2 rounded-md border border-line bg-gray-50/60 dark:bg-white/[0.02] p-2.5">
      <div className="flex items-center justify-between">
        <p className="text-[10px] font-semibold uppercase tracking-[0.08em] text-content-secondary">
          Run receipt
        </p>
        <span
          className={cn(
            'inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium',
            verified
              ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400'
              : 'bg-rose-50 text-rose-700 dark:bg-rose-500/10 dark:text-rose-400',
          )}
          title={verified ? 'The stored snapshot matches its digest.' : 'The stored snapshot does not match its digest.'}
        >
          {verified ? <ShieldCheck size={11} /> : <ShieldAlert size={11} />}
          {verified ? 'Verified' : 'Tampered'}
          <span className="font-mono opacity-60">· {algo}{receipt.kid ? ` · ${receipt.kid}` : ''}</span>
        </span>
      </div>

      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11px]">
        <Row label="Model">{content.run.model ?? '—'}</Row>
        <Row label="Tokens">
          {usage.totalTokens.toLocaleString()}
          <span className="text-content-secondary"> ({usage.inputTokens.toLocaleString()} in · {usage.outputTokens.toLocaleString()} out)</span>
        </Row>
        <Row label="Duration">{formatDuration(content.timing.durationMs)}</Row>
        <Row label="Work">
          {work.steps} step{work.steps === 1 ? '' : 's'} · {work.commits} commit{work.commits === 1 ? '' : 's'}
          {work.pullRequest && (
            <a
              href={work.pullRequest.url}
              target="_blank"
              rel="noopener noreferrer"
              className="ml-1 inline-flex items-center gap-0.5 text-blue-600 hover:underline dark:text-blue-400"
            >
              <GitPullRequest size={11} /> {work.pullRequest.number ? `PR #${work.pullRequest.number}` : 'PR'}
            </a>
          )}
          {work.checks.total > 0 && (
            <span className="text-content-secondary"> · checks {work.checks.passed}✓ {work.checks.failed}✗</span>
          )}
        </Row>
        <Row label="Digest">
          <button onClick={copy} className="group inline-flex items-center gap-1 font-mono text-[10px] text-content-secondary hover:text-content-secondary dark:hover:text-content" title="Copy full digest">
            {digest.slice(0, 12)}…{digest.slice(-6)}
            {copied ? <Check size={10} className="text-emerald-500" /> : <Copy size={10} className="opacity-0 transition group-hover:opacity-100" />}
          </button>
        </Row>
        <Row label="Issued">{formatRelative(receipt.issuedAt)}</Row>
      </dl>

      {verified && (
        <button
          onClick={() => void exportAttestation()}
          disabled={exporting}
          className="mt-2 inline-flex items-center gap-1 text-[10.5px] font-medium text-accent hover:underline disabled:opacity-50"
          title="Download a portable, signed attestation of this receipt (recorded in the export ledger)"
        >
          <FileDown size={11} />
          {exporting ? 'Exporting…' : 'Export attestation'}
        </button>
      )}
      {exportError && <p className="mt-1 text-[10px] text-rose-600 dark:text-rose-400">{exportError}</p>}
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-content-secondary">{label}</dt>
      <dd className="min-w-0 text-content">{children}</dd>
    </>
  );
}

function formatDuration(ms: number | null): string {
  if (ms == null) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem ? `${m}m ${rem}s` : `${m}m`;
}
