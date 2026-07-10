import { cn } from '@/lib/cn';

// ─── View-mode toggle button ───
export function ViewToggleButton({
  active, onClick, icon, label,
}: {
  active: boolean; onClick: () => void; icon: React.ReactNode; label: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'inline-flex items-center gap-1.5 px-2 py-1 rounded text-[11px] font-medium transition-colors',
        active
          ? 'bg-surface text-content shadow-sm'
          : 'text-content-secondary hover:text-content',
      )}
      aria-pressed={active}
      title={`${label} view`}
    >
      {icon}
      {label}
    </button>
  );
}
