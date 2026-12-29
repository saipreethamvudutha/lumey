import { useState, useRef, useEffect } from 'react';
import { Moon, Sun, Search, LogOut, UserCircle, ChevronDown, Radio, Plus, SquarePen, FolderPlus } from 'lucide-react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '@/hooks/useAuth';
import { useAuthStore } from '@/stores/authStore';
import { useUIStore } from '@/stores/uiStore';
import { useFleetOverview } from '@/hooks/useFleet';
import { NotificationBell } from '@/components/notifications/NotificationBell';
import { Tooltip, UserAvatar, useConfirm } from '@/components/ui';
import { ROLE_LABELS, UserRole } from '@lumey/shared';
import { cn } from '@/lib/cn';
import { Z } from '@/lib/zIndex';

/**
 * Global fleet status — the always-on "AI operations cockpit" cue. Shows the
 * number of agent runs currently in flight (polled ~10s) with a live pulse, and
 * jumps to the Fleet console. Mounted only for staff, so clients never poll it.
 */
function FleetStatusPill() {
  const { data } = useFleetOverview();
  const navigate = useNavigate();
  const active = data?.totals.active ?? 0;
  return (
    <Tooltip content="Agent fleet — runs in flight" side="bottom">
      <button
        onClick={() => navigate('/fleet')}
        className={cn(
          'hidden sm:inline-flex items-center gap-1.5 h-8 rounded-md px-2.5 text-[12px] font-medium transition-colors',
          active > 0
            ? 'bg-brand-50 text-brand-700 hover:bg-brand-100 dark:bg-brand-500/15 dark:text-brand-300'
            : 'text-content-muted hover:bg-surface-muted dark:hover:bg-surface-muted',
        )}
        aria-label="Agent fleet status"
      >
        <Radio size={13} className={active > 0 ? 'animate-pulse' : ''} />
        {active > 0 ? <span>{active} active</span> : <span className="hidden lg:inline">Fleet idle</span>}
      </button>
    </Tooltip>
  );
}

export function TopBar() {
  const user = useAuthStore((s) => s.user);
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const { logout } = useAuth();
  const { darkMode, toggleDarkMode } = useUIStore();
  const navigate = useNavigate();
  const location = useLocation();
  const confirm = useConfirm();

  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const createRef = useRef<HTMLDivElement>(null);

  // The project currently in view (if any) — lets "New task" land in the right
  // board instead of dropping the user on a project picker.
  const currentProjectId = location.pathname.match(/\/projects\/([^/]+)/)?.[1];
  const canCreate = user && user.role !== UserRole.CLIENT;

  // Synthesize Cmd+K so the existing CommandPalette (which owns its own state
  // and listens for that shortcut) can stay untouched.
  const openCommandPalette = () => {
    const event = new KeyboardEvent('keydown', { key: 'k', metaKey: true, ctrlKey: true, bubbles: true });
    document.dispatchEvent(event);
  };

  const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform);

  // Dismiss the account menu on outside-click + Escape.
  useEffect(() => {
    if (!menuOpen) return;
    const onClick = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setMenuOpen(false);
    document.addEventListener('mousedown', onClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  // Dismiss the create menu on outside-click + Escape.
  useEffect(() => {
    if (!createOpen) return;
    const onClick = (e: MouseEvent) => {
      if (!createRef.current?.contains(e.target as Node)) setCreateOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setCreateOpen(false);
    document.addEventListener('mousedown', onClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [createOpen]);

  const go = (path: string) => {
    setMenuOpen(false);
    navigate(path);
  };

  const create = (path: string) => {
    setCreateOpen(false);
    navigate(path);
  };

  const handleLogout = async () => {
    setMenuOpen(false);
    if (await confirm({
      title: 'Sign out?',
      body: 'You will need to sign in again to access Lumey.',
      confirmLabel: 'Sign out',
      cancelLabel: 'Stay signed in',
      tone: 'brand',
    })) {
      await logout(); // also ends the session on the server
    }
  };

  const menuItem = 'w-full flex items-center gap-2.5 px-3 py-2 text-[13px] rounded-md transition-colors text-left';

  return (
    <header className="h-14 flex items-center justify-between gap-4 px-5 shrink-0 bg-surface backdrop-blur-xl border-b border-line transition-colors">
      {/* Search trigger — ⌘K command-palette affordance */}
      <button
        onClick={openCommandPalette}
        className="group flex items-center gap-2.5 h-8 px-3 max-w-md w-full rounded-md
                   bg-surface-muted hover:bg-gray-200/80 dark:bg-surface dark:hover:bg-surface-muted
                   border border-transparent hover:border-line-strong
                   text-content-secondary transition-colors"
        title="Open command palette"
      >
        <Search size={14} className="shrink-0" />
        <span className="text-[13px] flex-1 text-left">Search or jump to…</span>
        <kbd className="ml-2 hidden sm:inline-flex items-center gap-0.5 text-[10px] font-mono font-medium text-content-muted shrink-0">
          <span className="px-1 h-4 rounded bg-surface border border-line inline-flex items-center">{isMac ? '⌘' : 'Ctrl'}</span>
          <span className="px-1 h-4 rounded bg-surface border border-line inline-flex items-center">K</span>
        </kbd>
      </button>

      {/* Right actions */}
      <div className="flex items-center gap-1 shrink-0">
        {/* Global create — the always-available "start something" action. Staff
            only; a context-aware New task lands in the board you're already in. */}
        {canCreate && (
          <div className="relative mr-1" ref={createRef}>
            <button
              onClick={() => setCreateOpen((o) => !o)}
              className="inline-flex items-center gap-1 h-8 rounded-md bg-accent px-2.5 text-[13px] font-medium text-white shadow-sm transition-colors hover:bg-accent-strong"
              aria-haspopup="menu"
              aria-expanded={createOpen}
            >
              <Plus size={15} />
              <span className="hidden sm:inline">New</span>
              <ChevronDown size={13} className={cn('transition-transform', createOpen && 'rotate-180')} />
            </button>

            {createOpen && (
              <div
                role="menu"
                className="absolute right-0 top-full mt-2 w-56 rounded-xl overflow-hidden bg-surface border border-line shadow-pop dark:shadow-pop-dark animate-scale-in origin-top-right p-1.5"
                style={{ zIndex: Z.popover }}
              >
                <button
                  onClick={() => create(currentProjectId ? `/projects/${currentProjectId}/tasks/new` : '/projects')}
                  className={cn(menuItem, 'text-content hover:bg-surface-muted')}
                  role="menuitem"
                >
                  <SquarePen size={16} className="text-accent" />
                  <span className="flex-1">New task</span>
                  {!currentProjectId && <span className="text-[10px] text-content-muted">pick a project</span>}
                </button>
                <button
                  onClick={() => create('/projects/new')}
                  className={cn(menuItem, 'text-content hover:bg-surface-muted')}
                  role="menuitem"
                >
                  <FolderPlus size={16} className="text-accent" />
                  New project
                </button>
              </div>
            )}
          </div>
        )}
        {user && user.role !== UserRole.CLIENT && <FleetStatusPill />}
        <Tooltip content={darkMode ? 'Switch to light mode' : 'Switch to dark mode'} side="bottom">
          <button
            onClick={toggleDarkMode}
            className="w-8 h-8 inline-flex items-center justify-center rounded-md
                       text-content-muted hover:text-content hover:bg-surface-muted
                       dark:hover:text-content dark:hover:bg-surface-muted
                       transition-colors"
            aria-label={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
          >
            {darkMode ? <Sun size={16} /> : <Moon size={16} />}
          </button>
        </Tooltip>

        {isAuthenticated && <NotificationBell />}

        {user && (
          <div className="relative ml-1" ref={menuRef}>
            <button
              onClick={() => setMenuOpen((o) => !o)}
              className="flex items-center gap-1 rounded-full p-0.5 hover:bg-surface-muted transition-colors"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-label="Account menu"
            >
              <UserAvatar user={user} size="md" ring />
              <ChevronDown size={13} className={cn('text-content-muted transition-transform', menuOpen && 'rotate-180')} />
            </button>

            {menuOpen && (
              <div
                role="menu"
                className="absolute right-0 top-full mt-2 w-60 rounded-xl overflow-hidden bg-surface border border-line shadow-pop dark:shadow-pop-dark animate-scale-in origin-top-right"
                style={{ zIndex: Z.popover }}
              >
                {/* Identity header */}
                <div className="flex items-center gap-2.5 px-3 py-3 border-b border-line/70">
                  <UserAvatar user={user} size="lg" />
                  <div className="min-w-0">
                    <p className="text-[13px] font-medium text-content truncate">{user.name}</p>
                    <p className="text-[11px] text-content-secondary truncate">{user.email}</p>
                  </div>
                </div>

                <div className="p-1.5">
                  <span className="block px-3 pt-1 pb-1.5 text-[10px] font-semibold uppercase tracking-wide text-content-muted">
                    {ROLE_LABELS[user.role as UserRole]}
                  </span>
                  <button
                    onClick={() => go('/account')}
                    className={cn(menuItem, 'text-content hover:bg-surface-muted')}
                    role="menuitem"
                  >
                    <UserCircle size={16} className="text-content-secondary" />
                    Your profile &amp; settings
                  </button>
                  <button
                    onClick={toggleDarkMode}
                    className={cn(menuItem, 'justify-between text-content hover:bg-surface-muted')}
                    role="menuitem"
                  >
                    <span className="flex items-center gap-2.5">
                      {darkMode ? <Sun size={16} className="text-content-secondary" /> : <Moon size={16} className="text-content-secondary" />}
                      Theme
                    </span>
                    <span className="text-[11px] text-content-muted">{darkMode ? 'Dark' : 'Light'}</span>
                  </button>
                </div>

                <div className="p-1.5 border-t border-line/70">
                  <button
                    onClick={handleLogout}
                    className={cn(menuItem, 'text-danger-600 dark:text-danger-500 hover:bg-danger-50 dark:hover:bg-danger-500/10')}
                    role="menuitem"
                  >
                    <LogOut size={16} />
                    Sign out
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </header>
  );
}
