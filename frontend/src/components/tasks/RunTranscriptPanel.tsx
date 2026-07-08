import { useEffect, useRef, useState } from 'react';
import { MessagesSquare, ChevronRight, User, Bot, Wrench, Cog } from 'lucide-react';
import { useRunTranscript } from '@/hooks/useAgentRuns';
import type { RunTranscript, TranscriptMessage } from '@/api/agentRuns';
import { cn } from '@/lib/cn';

/**
 * The run's durable conversation — the ground-truth model messages the loop
 * accumulated (assistant turns, tool calls, tool results), persisted as the run
 * ran. This is the raw record behind the human-facing step trace: exactly what
 * the agent said and every tool's real arguments/results. Collapsed by default
 * (transcripts get long); renders only once the loop has written one.
 */
export function RunTranscriptPanel({ taskId, runId, enabled, live = false, liveTail }: { taskId: string; runId: string; enabled: boolean; live?: boolean; liveTail?: string }) {
  // `live` = the run is still moving: the panel polls, opens by default, and
  // follows the newest message — watch the agent think, Claude-style.
  const { data: transcript } = useRunTranscript(taskId, runId, { enabled, live });
  const [open, setOpen] = useState(live);
  // With a streaming tail we render even before the first durable snapshot
  // lands, so the very first turn is visible as it's being written.
  if ((!transcript || transcript.messages.length === 0) && !liveTail) return null;
  const shown: RunTranscript = transcript ?? { runId, messages: [], turns: 0, revisions: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, updatedAt: '' };
  return <TranscriptCard transcript={shown} open={open} live={live} liveTail={liveTail} onToggle={() => setOpen((o) => !o)} />;
}

function TranscriptCard({ transcript, open, live, liveTail, onToggle }: { transcript: RunTranscript; open: boolean; live?: boolean; liveTail?: string; onToggle: () => void }) {
  const { messages, turns, totalTokens } = transcript;
  const endRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (open && live) endRef.current?.scrollIntoView({ block: 'nearest' });
  }, [open, live, messages.length, liveTail]);
  return (
    <div className="mt-2 rounded-md border border-line bg-gray-50/60 dark:bg-white/[0.02]">
      <button
        onClick={onToggle}
        className="flex w-full items-center gap-2 px-2.5 py-2 text-left"
        aria-expanded={open}
      >
        <ChevronRight size={12} className={cn('shrink-0 text-content-muted transition-transform', open && 'rotate-90')} />
        <MessagesSquare size={12} className="shrink-0 text-content-secondary" />
        <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-content-secondary">
          Conversation
        </span>
        <span className="text-[10px] text-content-secondary">
          {messages.length} message{messages.length === 1 ? '' : 's'} · {turns} turn{turns === 1 ? '' : 's'}
          {totalTokens > 0 && ` · ${totalTokens.toLocaleString()} tokens`}
        </span>
        {live && (
          <span className="ml-auto inline-flex items-center gap-1 text-[9px] font-bold uppercase tracking-wide text-emerald-500">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" /> Live
          </span>
        )}
      </button>

      {open && (
        <ol className={cn('space-y-1.5 border-t border-line px-2.5 py-2', live && 'max-h-80 overflow-y-auto')}>
          {messages.map((m, i) => (
            <MessageRow key={i} message={m} />
          ))}
          {/* The in-flight assistant turn, streamed token-by-token. Ephemeral:
              once the turn is recorded, the durable message above replaces it. */}
          {liveTail && (
            <li className="flex items-start gap-1.5 text-[11px]">
              <Bot size={11} className="mt-0.5 shrink-0 text-blue-600 dark:text-blue-400" />
              <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-content">
                {liveTail}
                <span className="ml-0.5 inline-block h-3 w-1.5 animate-pulse bg-accent align-middle" aria-hidden />
              </p>
            </li>
          )}
          <li ref={endRef} aria-hidden className="h-0" />
        </ol>
      )}
    </div>
  );
}

const ROLE: Record<TranscriptMessage['role'], { label: string; Icon: typeof User; cls: string }> = {
  system: { label: 'system', Icon: Cog, cls: 'text-content-secondary' },
  user: { label: 'user', Icon: User, cls: 'text-sky-600 dark:text-sky-400' },
  assistant: { label: 'assistant', Icon: Bot, cls: 'text-blue-600 dark:text-blue-400' },
  tool: { label: 'tool', Icon: Wrench, cls: 'text-amber-600 dark:text-amber-400' },
};

function MessageRow({ message }: { message: TranscriptMessage }) {
  const role = ROLE[message.role];
  const Icon = role.Icon;
  return (
    <li className="text-[11px]">
      <div className="flex items-center gap-1">
        <Icon size={11} className={role.cls} />
        <span className={cn('font-medium', role.cls)}>{role.label}</span>
        {message.name && <span className="font-mono text-[10px] text-content-secondary">· {message.name}</span>}
      </div>
      {message.content.trim() && (
        <p className="mt-0.5 whitespace-pre-wrap break-words pl-4 text-content/90">
          {message.content}
        </p>
      )}
      {message.toolCalls?.map((c) => (
        <p key={c.id} className="mt-0.5 pl-4 font-mono text-[10px] text-content-secondary">
          → {c.name}({c.arguments})
        </p>
      ))}
    </li>
  );
}
