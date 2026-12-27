/**
 * The built-in coding toolset. Each tool is small, typed, and acts only through
 * the sandbox — so path containment, exec bounds, and guardrails apply by
 * construction. Tool *errors are data*: a handler throws on a bad request (file
 * missing, ambiguous edit, blocked command) and the ToolRunner turns that into
 * an `ok:false` result the model reads and reacts to — it never crashes the run.
 *
 * A non-zero exit from `bash` is NOT a tool failure: a failing test is a result
 * the agent should see and act on, so `bash` reports the exit code in its output
 * and still succeeds as a tool.
 */
import { promises as fs } from 'fs';
import path from 'path';
import { z } from 'zod';
import {
  type CommandGuardrailPolicy,
  DEFAULT_ALLOWED_BINARIES,
  checkCommand,
} from './guardrails';
import { SandboxPathError } from '../sandbox/sandbox';
import type { ToolContext, ToolDefinition, ToolOutput } from './types';

const MAX_READ_CHARS = 100_000;
const GREP_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.next', 'coverage', 'build']);
const GREP_MAX_MATCHES = 200;
const GREP_MAX_FILE_BYTES = 1_000_000;
const GREP_MAX_MS = 5_000;
const GREP_MAX_LINE_CHARS = 10_000;

/**
 * Ranged reads exist because models ask for them unprompted. Without the
 * parameters in the schema, a provider that validates tool calls server-side
 * (Groq) rejects the whole request with 400 `tool_use_failed` — which the
 * runtime cannot turn into data, because it never sees the call. The agent
 * loses the turn to a capability gap, not to a mistake.
 *
 * Absent both parameters the behaviour is byte-identical to before, so an
 * unranged read stays comparable across this change.
 */
export const readFileTool: ToolDefinition<{ path: string; line_start?: number; line_end?: number }> = {
  name: 'read_file',
  description:
    'Read a UTF-8 text file from the workspace. Pass line_start/line_end to read a 1-indexed, inclusive line range instead of the whole file.',
  mutates: false,
  schema: z.object({
    path: z.string().describe('Workspace-relative file path.'),
    line_start: z.number().int().describe('First line to return, 1-indexed and inclusive. Defaults to the first line.').optional(),
    line_end: z.number().int().describe('Last line to return, 1-indexed and inclusive. Defaults to the last line.').optional(),
  }),
  async handler({ path: p, line_start, line_end }, { sandbox }: ToolContext): Promise<ToolOutput> {
    const text = await sandbox.readFile(p);
    if (line_start === undefined && line_end === undefined) {
      const whole = capped(text);
      return whole.truncated ? { content: whole.content, data: { truncated: true } } : { content: whole.content };
    }

    // Reject what cannot be honoured; clamp what merely overshoots. A model
    // paginating past the end has finished, not erred — telling it the total
    // is more useful than refusing the call.
    if (line_start !== undefined && line_start < 1) throw new Error(`line_start must be >= 1 (lines are 1-indexed), got ${line_start}`);
    if (line_end !== undefined && line_end < 1) throw new Error(`line_end must be >= 1 (lines are 1-indexed), got ${line_end}`);
    if (line_start !== undefined && line_end !== undefined && line_end < line_start) {
      throw new Error(`line_end (${line_end}) is before line_start (${line_start})`);
    }

    const lines = text.split('\n');
    const start = line_start ?? 1;
    const end = Math.min(line_end ?? lines.length, lines.length);
    if (start > lines.length) {
      return { content: `…[no lines: ${p} has ${lines.length}]`, data: { lineStart: start, lineEnd: end, totalLines: lines.length } };
    }
    const out = capped(lines.slice(start - 1, end).join('\n'));
    return {
      content: `${out.content}\n…[lines ${start}-${end} of ${lines.length}]`,
      data: { lineStart: start, lineEnd: end, totalLines: lines.length, truncated: out.truncated },
    };
  },
};

function capped(text: string): { content: string; truncated: boolean } {
  if (text.length > MAX_READ_CHARS) {
    return { content: `${text.slice(0, MAX_READ_CHARS)}\n…[truncated at ${MAX_READ_CHARS} chars]`, truncated: true };
  }
  return { content: text, truncated: false };
}

export const writeFileTool: ToolDefinition<{ path: string; content: string }> = {
  name: 'write_file',
  description: 'Create or overwrite a UTF-8 text file (parent dirs are created).',
  mutates: true,
  schema: z.object({
    path: z.string().describe('Workspace-relative file path.'),
    content: z.string().describe('Full file content to write.'),
  }),
  async handler({ path: p, content }, { sandbox }: ToolContext): Promise<ToolOutput> {
    await sandbox.writeFile(p, content);
    return { content: `Wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${p}`, data: { path: p } };
  },
};

export const editFileTool: ToolDefinition<{ path: string; find: string; replace: string; replaceAll?: boolean }> = {
  name: 'edit_file',
  description: 'Replace an exact substring in a file. Fails if the substring is missing, or appears more than once unless replaceAll is set.',
  mutates: true,
  schema: z.object({
    path: z.string().describe('Workspace-relative file path.'),
    find: z.string().describe('Exact substring to replace.'),
    replace: z.string({ error: 'say what to put there instead; use "" to delete the text' }).describe('Replacement text. Use "" to delete the found text.'),
    replaceAll: z.boolean().describe('Replace every occurrence instead of requiring a unique match.').optional(),
  }),
  async handler({ path: p, find, replace, replaceAll }, { sandbox }: ToolContext): Promise<ToolOutput> {
    const original = await sandbox.readFile(p);
    // Models write \n. In a file with Windows line endings, match and keep those.
    if (!original.includes(find) && original.includes('\r\n')) {
      const crlf = (s: string) => s.replace(/\r?\n/g, '\r\n');
      find = crlf(find);
      replace = crlf(replace);
    }
    const count = original.split(find).length - 1;
    // Showing the text saves the turn a small model would spend guessing again.
    if (count === 0) throw new Error(`substring not found in ${p}. ${original.length <= 4_000 ? `The file says exactly:\n${original}` : 'Read the file first, then copy the text exactly.'}`);
    if (count > 1 && !replaceAll) throw new Error(`substring is not unique in ${p} (${count} matches); set replaceAll to replace all`);
    const updated = replaceAll ? original.split(find).join(replace) : original.replace(find, () => replace); // a function, so `$&` in code stays as written
    await sandbox.writeFile(p, updated);
    return { content: `Replaced ${replaceAll ? count : 1} occurrence(s) in ${p}`, data: { path: p, replaced: replaceAll ? count : 1 } };
  },
};

export const listDirTool: ToolDefinition<{ path?: string }> = {
  name: 'list_dir',
  description: 'List the entries of a workspace directory (non-recursive).',
  mutates: false,
  schema: z.object({ path: z.string().describe('Workspace-relative directory. Defaults to root.').optional() }),
  async handler({ path: p }, { sandbox }: ToolContext): Promise<ToolOutput> {
    const entries = await sandbox.list(p ?? '.');
    return { content: entries.join('\n') || '(empty)', data: { entries } };
  },
};

export const grepTool: ToolDefinition<{ pattern: string; path?: string; flags?: string }> = {
  name: 'grep',
  description: 'Search workspace files for a regular expression, returning matching lines as path:line:text.',
  mutates: false,
  schema: z.object({
    pattern: z.string().describe('Regular expression to search for.'),
    path: z.string().describe('Workspace-relative directory to search. Defaults to root.').optional(),
    flags: z.string().describe('Regex flags, e.g. "i". "g" is always applied.').optional(),
  }),
  async handler({ pattern, path: p, flags }, { sandbox, signal }: ToolContext): Promise<ToolOutput> {
    // The pattern is model output running through a SYNCHRONOUS regex engine —
    // a catastrophic-backtracking pattern would block the event loop for the
    // whole process, freezing every run. Refuse the risky shapes up front and
    // hold a wall-clock budget while matching.
    if (riskyGrepPattern(pattern)) {
      throw new Error('regex rejected: too long or contains a nested quantifier (ReDoS risk) — simplify the pattern');
    }
    let re: RegExp;
    try {
      re = new RegExp(pattern, flags?.includes('i') ? 'i' : '');
    } catch (e) {
      throw new Error(`invalid regex: ${e instanceof Error ? e.message : String(e)}`);
    }
    const root = sandbox.resolve(p ?? '.');
    // Listing through the sandbox applies its symlink check to the start path,
    // which the direct walk below would otherwise follow out of the workspace.
    await sandbox.list(p ?? '.').catch((e) => {
      if (e instanceof SandboxPathError) throw e;
    });
    const hidden = new Set(sandbox.hiddenFiles?.map((f) => path.join(sandbox.root, f)));
    const matches: string[] = [];
    const deadline = Date.now() + GREP_MAX_MS;
    let timedOut = false;
    await walk(root, async (file) => {
      if (matches.length >= GREP_MAX_MATCHES || timedOut || signal?.aborted || hidden.has(file)) return;
      if (Date.now() > deadline) {
        timedOut = true;
        return;
      }
      const stat = await fs.stat(file);
      if (stat.size > GREP_MAX_FILE_BYTES) return;
      let text: string;
      try {
        text = await fs.readFile(file, 'utf8');
      } catch {
        return; // unreadable / binary
      }
      const rel = path.relative(sandbox.root, file).split(path.sep).join('/');
      const lines = text.split('\n');
      for (let i = 0; i < lines.length && matches.length < GREP_MAX_MATCHES; i++) {
        const line = lines[i].length > GREP_MAX_LINE_CHARS ? lines[i].slice(0, GREP_MAX_LINE_CHARS) : lines[i];
        if (re.test(line)) matches.push(`${rel}:${i + 1}:${line.trim()}`);
      }
    }, () => timedOut || matches.length >= GREP_MAX_MATCHES || signal?.aborted === true);
    const capped = matches.length >= GREP_MAX_MATCHES;
    const notes = [
      capped ? `…[capped at ${GREP_MAX_MATCHES} matches]` : '',
      timedOut ? `…[search stopped at the ${GREP_MAX_MS}ms budget — narrow the path or pattern]` : '',
    ].filter(Boolean);
    return {
      content: [matches.length ? matches.join('\n') : '(no matches)', ...notes].join('\n'),
      data: { count: matches.length, capped, timedOut },
    };
  },
};

/**
 * Conservative ReDoS screen for model-supplied grep patterns: over-long
 * patterns and quantified groups that themselves contain a quantifier
 * (`(a+)+`-style star-height ≥ 2) are refused. May refuse a rare safe pattern;
 * never lets the classic catastrophic shapes through.
 */
function riskyGrepPattern(pattern: string): boolean {
  if (pattern.length > 300) return true;
  const groupStarts: number[] = [];
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      i++; // skip the escaped char
      continue;
    }
    if (ch === '(') groupStarts.push(i);
    else if (ch === ')') {
      const start = groupStarts.pop();
      if (start === undefined) continue;
      const next = pattern[i + 1];
      if (next === '*' || next === '+' || next === '{') {
        const body = pattern.slice(start + 1, i).replace(/\\./g, '');
        if (/[*+]|\{\d+,?\d*\}/.test(body)) return true; // linear form — no nested quantifier here either
      }
    }
  }
  return false;
}

/** `bash` needs a guardrail policy, so it's a factory rather than a constant. */
export function createBashTool(policy: CommandGuardrailPolicy = { allowedBinaries: DEFAULT_ALLOWED_BINARIES }): ToolDefinition<{
  command: string;
  timeoutMs?: number;
}> {
  return {
    name: 'bash',
    description: 'Run a shell command in the workspace. Restricted by guardrails; a non-zero exit is reported, not an error.',
    mutates: true,
    schema: z.object({
      command: z.string().describe('The shell command line to run.'),
      timeoutMs: z.number().describe('Kill the command after this many ms.').optional(),
    }),
    async handler({ command, timeoutMs }, { sandbox, signal }: ToolContext): Promise<ToolOutput> {
      const decision = checkCommand(command, policy);
      if (!decision.allowed) throw new Error(decision.reason ?? 'command blocked by guardrail');
      const res = await sandbox.exec('bash', ['-c', command], { timeoutMs, signal });
      const parts = [`exit ${res.timedOut ? 'TIMEOUT' : res.exitCode}`];
      if (res.stdout) parts.push(`--- stdout ---\n${res.stdout}`);
      if (res.stderr) parts.push(`--- stderr ---\n${res.stderr}`);
      if (res.truncated) parts.push('…[output truncated]');
      return { content: parts.join('\n'), data: res };
    },
  };
}

/** The default coding toolset. */
export function defaultTools(opts: { bashPolicy?: CommandGuardrailPolicy } = {}): ToolDefinition[] {
  return [
    readFileTool,
    writeFileTool,
    editFileTool,
    listDirTool,
    grepTool,
    createBashTool(opts.bashPolicy),
  ] as ToolDefinition[];
}

/** Depth-first walk over files, skipping noisy/large directories. */
async function walk(
  dir: string,
  onFile: (file: string) => Promise<void>,
  shouldStop?: () => boolean,
): Promise<void> {
  if (shouldStop?.()) return;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (shouldStop?.()) return;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (GREP_SKIP_DIRS.has(entry.name)) continue;
      await walk(full, onFile, shouldStop);
    } else if (entry.isFile()) {
      await onFile(full);
    }
  }
}
