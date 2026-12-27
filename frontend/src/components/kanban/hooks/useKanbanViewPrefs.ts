import { useEffect, useState } from 'react';

/**
 * localStorage-persisted board view preferences, scoped per project:
 *   - `view`: card style (sticky / compact / dense)
 *   - `collapsedColumns`: which status columns are folded
 *
 * Both survive Safari private mode (try/catch around every storage call).
 */
export function useKanbanViewPrefs(projectId: string) {
  // View mode: compact (dense card) vs sticky (column-tinted "wall of
  // stickies" look — the canonical board aesthetic and now the default
  // per May 2026 feedback). Persisted per-PROJECT in localStorage so an
  // admin can prefer sticky on a marketing project's kanban while
  // keeping engineering projects compact (QA K-M2: previously a single
  // `kanban.view` key shared across every project on every tab — toggling
  // in one unexpectedly flipped the others).
  //
  // Falls back to a global `kanban.view` if the per-project key isn't
  // set, so an existing user's preference still applies on a new
  // project. Wrapped in try/catch to survive Safari private mode
  // QuotaExceededError (QA K-L4).
  const viewKey = `kanban.view.${projectId}`;
  const [view, setView] = useState<'compact' | 'sticky' | 'dense'>(() => {
    if (typeof window === 'undefined') return 'sticky';
    try {
      const projectScoped = window.localStorage.getItem(viewKey);
      if (projectScoped === 'sticky' || projectScoped === 'compact' || projectScoped === 'dense') {
        return projectScoped;
      }
      const global = window.localStorage.getItem('kanban.view');
      if (global === 'compact' || global === 'dense') return global;
      // Default → sticky. The compact + dense views stay available
      // behind the toggle for users who prefer information density.
      return 'sticky';
    } catch {
      return 'sticky';
    }
  });
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try { window.localStorage.setItem(viewKey, view); } catch { /* private mode etc. */ }
  }, [view, viewKey]);

  // ─── Collapsed columns (2026-05-21 product owner feedback) ─────────────────
  //
  // Per-project Set of collapsed column ids. Persisted in localStorage so
  // a user who folds Done + Backlog once doesn't have to re-fold on
  // every visit. Try/catch survives Safari private mode (same pattern as
  // the view-mode key above).
  //
  // Key choice: `kanban.collapsed.{projectId}` so the preference is
  // per-project, like the view mode. Folding Done in an engineering
  // project shouldn't fold it in a CMS project.
  const collapsedKey = `kanban.collapsed.${projectId}`;
  const [collapsedColumns, setCollapsedColumns] = useState<Set<string>>(() => {
    if (typeof window === 'undefined') return new Set();
    try {
      const raw = window.localStorage.getItem(collapsedKey);
      if (!raw) return new Set();
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return new Set();
      return new Set(parsed.filter((s: unknown) => typeof s === 'string'));
    } catch {
      return new Set();
    }
  });
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(collapsedKey, JSON.stringify(Array.from(collapsedColumns)));
    } catch { /* private mode etc. */ }
  }, [collapsedColumns, collapsedKey]);
  const toggleCollapsed = (status: string) => {
    setCollapsedColumns((prev) => {
      const next = new Set(prev);
      if (next.has(status)) next.delete(status);
      else next.add(status);
      return next;
    });
  };

  return { view, setView, collapsedColumns, toggleCollapsed };
}
