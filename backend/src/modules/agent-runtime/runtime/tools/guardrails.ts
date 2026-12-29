/**
 * GuardrailEnforcer (command tier) — the server-side check at the `bash` tool
 * boundary. Path containment is the sandbox's job; this is the *command* gate:
 * a runaway-or-malicious shell line is refused before it ever spawns.
 *
 * Two layers, deny wins:
 *   - **Denylist** — patterns that are never acceptable inside a run (privilege
 *     escalation, host-destructive ops, exfiltration, fork bombs, writes to
 *     device files). These block regardless of the allowlist.
 *   - **Allowlist** — every command on the line must start with a binary we permit,
 *     including those after `;`, `&&`, `|` and inside `$(...)`.
 *     An empty allowlist means "deny by default", which is the safe posture for
 *     anything but trusted local dev.
 *
 * This is enforced where the agent can't reach around it (in-process, before
 * spawn). Hardening the *runtime* (container, dropped caps, no egress) is the
 * sandbox's job and stacks on top — guardrails and isolation are complementary.
 * This layer catches mistakes, not a determined attacker: an allowed `node` can
 * start any other program.
 */

export interface GuardrailDecision {
  readonly allowed: boolean;
  readonly reason?: string;
}

export interface CommandGuardrailPolicy {
  /** Permitted leading binaries. Empty ⇒ deny-by-default. */
  readonly allowedBinaries?: readonly string[];
  /** Extra deny patterns layered on top of the built-in ones. */
  readonly extraDenyPatterns?: readonly RegExp[];
}

/** Never-acceptable shell patterns, independent of any allowlist. */
const DENY_PATTERNS: readonly RegExp[] = [
  /\bsudo\b/, // privilege escalation
  /\bsu\b\s/, // switch user
  /\brm\s[-a-z0-9\s]{0,60}-[a-z]{0,8}[rf]/i, // rm -rf / -r / -fr / -r -f (bounded, ReDoS-safe)
  /\bmkfs\b/, // format a filesystem
  /\bdd\b[^|]*\bof=\/dev\//, // raw write to a device
  /[>]\s*\/dev\/(sd|nvme|disk)/, // redirect into a block device
  /\bchmod\s[-a-z0-9\s]{0,40}777\b/, // world-writable (bounded, ReDoS-safe)
  /\bcurl\b[^|]*\|\s*(sh|bash)\b/, // curl | sh
  /\bwget\b[^|]*\|\s*(sh|bash)\b/, // wget | sh
  /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;/, // fork bomb :(){ :|:& };:
  /\bshutdown\b|\breboot\b|\bhalt\b/, // host control
];

/** Reasonable default allowlist for local-dev coding work. */
export const DEFAULT_ALLOWED_BINARIES: readonly string[] = [
  'ls', 'cat', 'head', 'tail', 'wc', 'pwd', 'echo', 'printf',
  'grep', 'rg', 'find', 'sort', 'uniq', 'cut', 'tr', 'sed', 'awk', 'diff',
  'node', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'tsc', 'vitest', 'jest', 'eslint', 'prettier',
  'git', 'true', 'false', 'test', 'env',
  'cd', 'mkdir', 'touch', 'cp', 'mv', 'sleep', 'exit', 'export', 'set', '[',
];

/** Extract the leading binary token from a shell command line. */
export function leadingBinary(command: string): string {
  // Skip leading `VAR=val ` env assignments, one at a time (a bounded loop
  // instead of a nested-quantifier regex — no ReDoS surface). Cap the passes
  // so a pathological input can't spin.
  let trimmed = command.trim();
  const ASSIGN = /^[A-Za-z_]\w*=\S*\s+/; // single assignment, single-level quantifiers
  for (let i = 0; i < 16 && ASSIGN.test(trimmed); i++) {
    trimmed = trimmed.replace(ASSIGN, '');
  }
  const token = trimmed.split(/\s|;|&|\|/)[0] ?? '';
  return token.replace(/^.*\//, ''); // basename of e.g. /usr/bin/node
}

/** Shell words that introduce a command rather than being one. */
const INTRODUCES_COMMAND = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', 'time', '!', '{']);
/** Shell words that open or close a block and run nothing themselves. */
const RUNS_NOTHING = new Set(['for', 'case', 'select', 'done', 'fi', 'esac', '}']);

/** What a segment would run, without shell keywords and assignments; '' for nothing. */
function commandOf(segment: string): string {
  const words = segment.trim().split(/\s+/);
  while (words.length && (INTRODUCES_COMMAND.has(words[0]) || /^[A-Za-z_]\w*=/.test(words[0]))) words.shift();
  return !words.length || RUNS_NOTHING.has(words[0]) ? '' : words.join(' ');
}

/**
 * Cut a shell line into the commands it would run: at `;`, `&`, `|` and newlines
 * outside quotes, and inside `$(...)`, backticks and `(...)`. A small scanner, not
 * a shell parser: when unsure it yields an extra segment, which is refused.
 */
export function commandSegments(command: string): string[] {
  const segments: string[] = [];
  /** Enclosing contexts, each with the text collected before it opened. */
  const outer: { close: string; text: string; quoted: boolean }[] = [];
  const heredocs: string[] = [];
  let text = '';
  let quoted = false; // inside double quotes

  const cut = () => {
    segments.push(text);
    text = '';
  };
  const open = (close: string) => {
    outer.push({ close, text: `${text}_`, quoted });
    text = '';
    quoted = false;
  };
  const close = () => {
    cut();
    ({ text, quoted } = outer.pop()!);
  };

  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    const next = command[i + 1];
    if (c === '\\') {
      text += next === '\n' ? ' ' : c + (next ?? '');
      i++;
    } else if (c === '`') {
      if (outer[outer.length - 1]?.close === '`') close();
      else open('`');
    } else if (c === '$' && next === '(') {
      open(')');
      i++;
    } else if (c === '"') {
      quoted = !quoted;
      text += c;
    } else if (quoted) {
      text += c;
    } else if (c === "'") {
      const end = command.indexOf("'", i + 1);
      const stop = end === -1 ? command.length : end;
      text += command.slice(i, stop + 1).replace(/\s/g, '_');
      i = stop;
    } else if (c === '(') {
      open(')');
    } else if (c === ')') {
      if (outer[outer.length - 1]?.close === ')') close();
      else cut();
    } else if (c === '#' && (text === '' || /\s$/.test(text))) {
      while (i + 1 < command.length && command[i + 1] !== '\n') i++;
    } else if (c === '<' && next === '<' && command[i + 2] !== '<') {
      const delimiter = /^<<-?\s*(['"]?)([\w.-]+)\1/.exec(command.slice(i, i + 80));
      if (delimiter) {
        heredocs.push(delimiter[2]);
        i += delimiter[0].length - 1;
      } else text += c;
    } else if (c === '&' && (next === '>' || text.endsWith('>') || text.endsWith('<'))) {
      text += c; // 2>&1 and &>file are redirections
    } else if (c === '|' && text.endsWith('>')) {
      text += c; // >| forces an overwrite
    } else if (c === '\n') {
      cut();
      while (heredocs.length) {
        const delimiter = heredocs.shift()!;
        let line: string;
        do {
          const end = command.indexOf('\n', i + 1);
          line = command.slice(i + 1, end === -1 ? command.length : end);
          i = end === -1 ? command.length : end;
        } while (line.trim() !== delimiter && i < command.length);
      }
    } else if (c === ';' || c === '&' || c === '|') {
      cut();
    } else {
      text += c;
    }
  }
  cut();
  while (outer.length) close();
  return segments.map(commandOf).filter(Boolean);
}

export function checkCommand(command: string, policy: CommandGuardrailPolicy = {}): GuardrailDecision {
  const cmd = command.trim();
  if (!cmd) return { allowed: false, reason: 'empty command' };

  const denyList = [...DENY_PATTERNS, ...(policy.extraDenyPatterns ?? [])];
  for (const re of denyList) {
    if (re.test(cmd)) return { allowed: false, reason: `blocked by guardrail: matches ${re}` };
  }

  const allow = policy.allowedBinaries ?? [];
  if (allow.length === 0) {
    return { allowed: false, reason: 'no command allowlist configured (deny by default)' };
  }
  // The first word is checked as before, then every other command on the line.
  for (const segment of [cmd, ...commandSegments(cmd)]) {
    const bin = leadingBinary(segment);
    if (!allow.includes(bin)) {
      return { allowed: false, reason: `binary not on allowlist: ${bin}` };
    }
  }
  return { allowed: true };
}
