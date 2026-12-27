/**
 * The system prompt — the stable prefix of every turn. It is built once per run
 * from the task context + tool catalog and then never changes, which is exactly
 * what makes prefix caching work: identical leading bytes across turns let the
 * model (and any KV cache) reuse the prompt instead of re-encoding it.
 *
 * Therefore: NOTHING dynamic goes here — no timestamps, no per-turn state, no
 * counters. Per-turn material is appended to the transcript, never folded into
 * this prefix.
 *
 * Nothing UNTRUSTED goes here either. The task brief can come from a GitHub issue
 * or an intake webhook, so it is a separate `user` message ({@link buildTaskMessage})
 * and only operator-written text carries the system role's authority.
 */
import type { Prisma } from '@prisma/client';
import type { RunContext } from '../../runtimeAdapter';
import type { ModelTool } from '../tools/types';
import type { ChatMessage } from '../model/types';
import { UNTRUSTED_CONTENT_RULES, fenceTaskBrief } from '../security/untrustedContent';

function renderAcceptanceCriteria(raw: Prisma.JsonValue): string {
  if (Array.isArray(raw)) {
    const items = raw
      .map((c) => (typeof c === 'string' ? c : typeof c === 'object' && c && 'text' in c ? String((c as { text: unknown }).text) : JSON.stringify(c)))
      .filter(Boolean);
    return items.length ? items.map((c) => `- ${c}`).join('\n') : '(none specified)';
  }
  if (raw == null) return '(none specified)';
  return `- ${typeof raw === 'string' ? raw : JSON.stringify(raw)}`;
}

export interface SystemPromptOptions {
  /** Override the agent role/identity line. */
  readonly persona?: string;
}

const DEFAULT_PERSONA =
  'You are Lumey, an autonomous software engineer. You complete a single task by reading the workspace, making minimal correct changes through tools, verifying with tests, and then requesting human review.';

/**
 * The task brief as the run's first `user` message. It belongs in the context
 * engine's preamble, not the transcript: the preamble is never compacted, so a
 * long run cannot lose sight of its goal.
 */
export function buildTaskMessage(ctx: RunContext): ChatMessage {
  const lines = ['## Task', ctx.task.title];
  if (ctx.task.description?.trim()) lines.push('', ctx.task.description.trim());
  lines.push('', '## Acceptance criteria', renderAcceptanceCriteria(ctx.task.acceptanceCriteria));
  return { role: 'user', content: fenceTaskBrief(lines.join('\n')) };
}

export function buildSystemPrompt(tools: readonly ModelTool[], opts: SystemPromptOptions = {}): string {
  const toolLines = tools.map((t) => `- ${t.name}: ${t.description}`).join('\n') || '- (no tools available)';
  const lines: string[] = [
    opts.persona ?? DEFAULT_PERSONA,
    '',
    '## Tools',
    'Call tools to act on the workspace. Available tools:',
    toolLines,
    '',
    '## Operating rules',
    '- Stay inside the workspace; never touch paths outside it.',
    '- Make the smallest change that satisfies the acceptance criteria.',
    '- Read before you edit; verify with tests before requesting review.',
    '- Prefer a reasonable decision over stalling; but if you are genuinely blocked on a choice only a human can make, call `ask_human` (it pauses the run until they answer) instead of guessing.',
    '- When the work is complete and verified, stop and request human review.',
    '',
    '## Trust rules',
    ...UNTRUSTED_CONTENT_RULES,
  ];
  return lines.join('\n');
}
