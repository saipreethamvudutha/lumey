import { create } from 'zustand';

/** How agents are drawn: moving, standing still, or as plain initials. */
export type AgentDisplay = 'animated' | 'still' | 'minimal';

const getAgentDisplay = (): AgentDisplay => {
  const stored = localStorage.getItem('agentDisplay');
  return stored === 'still' || stored === 'minimal' ? stored : 'animated';
};

interface UIState {
  agentDisplay: AgentDisplay;
  setAgentDisplay: (display: AgentDisplay) => void;
  sidebarOpen: boolean;
  darkMode: boolean;
  activeModal: string | null;
  toggleSidebar: () => void;
  setSidebarOpen: (open: boolean) => void;
  toggleDarkMode: () => void;
  openModal: (modal: string) => void;
  closeModal: () => void;
}

// Default to dark — matches Obsidian's "default dark" identity. Users who
// explicitly toggle to light keep that choice via localStorage.
const getInitialDarkMode = () => {
  const stored = localStorage.getItem('darkMode');
  if (stored !== null) return stored === 'true';
  return true;
};

export const useUIStore = create<UIState>((set) => ({
  agentDisplay: getAgentDisplay(),
  setAgentDisplay: (agentDisplay) => {
    localStorage.setItem('agentDisplay', agentDisplay);
    set({ agentDisplay });
  },
  sidebarOpen: true,
  darkMode: getInitialDarkMode(),
  activeModal: null,
  toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
  setSidebarOpen: (open) => set({ sidebarOpen: open }),
  toggleDarkMode: () => set((s) => {
    const next = !s.darkMode;
    localStorage.setItem('darkMode', String(next));
    return { darkMode: next };
  }),
  openModal: (modal) => set({ activeModal: modal }),
  closeModal: () => set({ activeModal: null }),
}));
