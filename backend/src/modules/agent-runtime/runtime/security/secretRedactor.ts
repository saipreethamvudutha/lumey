/**
 * Secret redaction — a credential that reaches the model is already leaked: it is
 * sent to the model provider, saved in the transcript, shown in the trace, and can
 * be repeated in a pull request (OWASP LLM02 Sensitive Information Disclosure).
 *
 * Two ways of recognising one:
 *   - **Exact values** — this process's own secrets, taken from the environment.
 *     No guessing, so this catches a secret in any format.
 *   - **Known formats** — keys that are not ours but are recognisable, such as a
 *     GitHub token committed to the repository the agent is working on.
 *
 * Limits: a secret that is encoded, split across lines, or in a private format is
 * not recognised. Keeping secrets out of the sandbox is still the real control.
 */

const MARK = 'lumey-redacted';

const placeholder = (kind: string): string => `[${MARK}:${kind}]`;

/** True when text carries one of our placeholders, i.e. it was copied from redacted output. */
export function containsRedaction(text: string): boolean {
  return text.includes(`[${MARK}:`);
}

const KNOWN_FORMATS: ReadonlyArray<{ readonly kind: string; readonly pattern: RegExp }> = [
  { kind: 'private-key', pattern: /-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,30}PRIVATE KEY-----|$)/g },
  { kind: 'github-token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{50,255})\b/g },
  { kind: 'aws-access-key', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { kind: 'api-key', pattern: /\bsk-[A-Za-z0-9_-]{32,255}/g },
  { kind: 'slack-token', pattern: /\bxox[abeprs]-[A-Za-z0-9-]{20,255}/g },
  { kind: 'google-api-key', pattern: /\bAIza[A-Za-z0-9_-]{35}/g },
];

const SECRET_NAME = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|DATABASE_URL|DSN)|^LUMEY_SETUP_/i;
/** Shorter values ("postgres", "true") would match ordinary code. */
const MIN_SECRET_LENGTH = 12;

function secretValues(env: NodeJS.ProcessEnv): string[] {
  const values = new Set<string>();
  const add = (v: string | undefined) => {
    if (v && v.length >= MIN_SECRET_LENGTH) values.add(v);
  };
  for (const [name, value] of Object.entries(env)) {
    if (!value || !SECRET_NAME.test(name)) continue;
    add(value);
    try {
      add(decodeURIComponent(new URL(value).password)); // the password inside a connection URL
    } catch {
      // not a URL
    }
  }
  // Longest first, so a secret containing another is replaced whole.
  return [...values].sort((a, b) => b.length - a.length);
}

export interface RedactionResult {
  readonly text: string;
  /** What was hidden, by kind. Never the value. */
  readonly kinds: readonly string[];
}

export type SecretRedactor = (text: string) => RedactionResult;

export function createSecretRedactor(env: NodeJS.ProcessEnv = process.env): SecretRedactor {
  const own = secretValues(env);
  return (input) => {
    let text = input;
    const kinds = new Set<string>();
    for (const value of own) {
      if (!text.includes(value)) continue;
      text = text.split(value).join(placeholder('platform-secret'));
      kinds.add('platform-secret');
    }
    for (const { kind, pattern } of KNOWN_FORMATS) {
      text = text.replace(pattern, () => {
        kinds.add(kind);
        return placeholder(kind);
      });
    }
    return { text, kinds: [...kinds] };
  };
}
