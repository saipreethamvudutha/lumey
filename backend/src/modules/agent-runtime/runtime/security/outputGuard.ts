/**
 * The output guard — every tool result passes through here on its way to the
 * model, for the lead agent and its sub-agents alike. It hides secrets, and
 * reports (without blocking) text that looks like a prompt injection.
 *
 * Injection is reported rather than blocked because the phrases also turn up in
 * honest files: this repository's own security docs would trip the detector.
 */
import { detectInjection } from './untrustedContent';
import type { SecretRedactor } from './secretRedactor';

export interface OutputFinding {
  readonly kind: 'secret' | 'injection';
  readonly tool: string;
  /** Which secret formats or injection patterns matched. Never the matched text. */
  readonly matches: readonly string[];
}

export type OutputGuard = (tool: string, content: string) => string;

export function createOutputGuard(opts: {
  redact: SecretRedactor;
  /** Called once per tool and kind, so a loop cannot flood the trace. */
  onFinding: (finding: OutputFinding) => void;
}): OutputGuard {
  const reported = new Set<string>();
  const report = (finding: OutputFinding) => {
    if (!finding.matches.length) return;
    const key = `${finding.kind}:${finding.tool}:${[...finding.matches].sort().join()}`;
    if (reported.has(key)) return;
    reported.add(key);
    opts.onFinding(finding);
  };
  return (tool, content) => {
    const { text, kinds } = opts.redact(content);
    report({ kind: 'secret', tool, matches: kinds });
    report({ kind: 'injection', tool, matches: detectInjection(content) });
    return text;
  };
}
