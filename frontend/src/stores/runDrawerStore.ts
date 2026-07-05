import { create } from 'zustand';

/**
 * Board-side run drawer (reference-image UX): clicking a card's run chip
 * opens the run's control panel NEXT TO the board instead of navigating
 * away — the operator keeps the kanban context while inspecting a run.
 */
export interface RunDrawerTarget {
  taskId: string;
  runId: string;
  /** Task context for the drawer header (link + title). */
  taskTitle?: string;
  taskRef?: string; // e.g. "CHK-206"
  projectId?: string;
}

interface RunDrawerState {
  target: RunDrawerTarget | null;
  open: (target: RunDrawerTarget) => void;
  close: () => void;
}

export const useRunDrawerStore = create<RunDrawerState>((set) => ({
  target: null,
  open: (target) => set({ target }),
  close: () => set({ target: null }),
}));
