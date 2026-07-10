import { useNavigate } from 'react-router-dom';
import { X, Trash2, Maximize2 } from 'lucide-react';
import { Can } from '@/components/auth/Can';
import { cn } from '@/lib/cn';
import { CopyLinkButton } from '../CopyLinkButton';

interface TaskDetailHeaderProps {
  projectId: string;
  taskId: string;
  onClose: () => void;
  onDelete: () => void;
}

/**
 * Sticky header/toolbar for the task-detail slide-over: close, copy-link,
 * open-full-page and delete affordances.
 */
export function TaskDetailHeader({ projectId, taskId, onClose, onDelete }: TaskDetailHeaderProps) {
  const navigate = useNavigate();
  return (
    <div className={cn(
      'sticky top-0 z-10 flex items-center justify-between px-6 py-3',
      'bg-surface backdrop-blur',
      'border-b border-line',
    )}>
      <button
        onClick={onClose}
        className="flex items-center gap-1 text-[13px] text-content-muted hover:text-content-secondary dark:hover:text-content transition-colors"
      >
        <X size={15} /> Close
      </button>
      <div className="flex items-center gap-1">
        <CopyLinkButton
          url={`${window.location.origin}/projects/${projectId}/tasks/${taskId}`}
          size="sm"
        />
        <button
          onClick={() => { onClose(); navigate(`/projects/${projectId}/tasks/${taskId}`); }}
          className="inline-flex items-center justify-center h-7 w-7 rounded-md text-content-secondary hover:bg-surface-muted hover:text-content transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40"
          aria-label="Open in full page"
          title="Open full page"
        >
          <Maximize2 size={12} />
        </button>
        <Can permission="task.delete">
          <button
            onClick={onDelete}
            className="ml-1 flex items-center gap-1 text-[13px] text-rose-500 hover:text-rose-700 dark:hover:text-rose-400 transition-colors"
          >
            <Trash2 size={13} /> Delete
          </button>
        </Can>
      </div>
    </div>
  );
}
