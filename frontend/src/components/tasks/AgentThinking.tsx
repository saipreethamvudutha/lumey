import { Bot } from 'lucide-react';
import { cn } from '@/lib/cn';

/**
 * A subtle, Claude-style "the agent is working" indicator — a breathing bot
 * glyph and three bouncing dots. Shown while a run is actively executing but
 * between recorded steps (the thinking phase), so the UI never looks frozen.
 * Motion is CSS-only and honours prefers-reduced-motion (see index.css).
 */
export function AgentThinking({ label = 'Agent is working', className }: { label?: string; className?: string }) {
  return (
    <div
      className={cn('inline-flex items-center gap-2 text-[11px] font-medium text-content-secondary', className)}
      role="status"
      aria-live="polite"
    >
      <span className="agent-breathe grid h-4 w-4 place-items-center rounded-full bg-accent-soft text-accent">
        <Bot size={10} />
      </span>
      <span>{label}</span>
      <span className="agent-thinking-dots inline-flex items-end gap-0.5" aria-hidden>
        <span className="h-1 w-1 rounded-full bg-accent" />
        <span className="h-1 w-1 rounded-full bg-accent" />
        <span className="h-1 w-1 rounded-full bg-accent" />
      </span>
    </div>
  );
}
