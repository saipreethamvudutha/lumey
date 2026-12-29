import api from './client';

export type Fit = 'fast' | 'slow' | 'too-big';
export interface LocalModels {
  hardware: { os: string; cpu: string; cores: number; memoryGb: number; freeMemoryGb: number; gpu: { name: string; memoryGb: number; freeGb: number | null } | null; unified: boolean };
  ollama: { url: string; version: string | null };
  installed: { name: string; sizeGb: number; fit: Fit; supportsTools: boolean | null; loaded: { gpuPercent: number } | null }[];
  catalog: { name: string; sizeGb: number; note: string; tested: boolean; fit: Fit; installed: boolean }[];
  recommended: string | null;
  ready: string | null;
  using: string | null;
  pulls: { name: string; status: string; percent: number | null; state: 'running' | 'done' | 'failed' | 'cancelled' }[];
}
export const getLocalModels = async (): Promise<LocalModels> => (await api.get('/models/local')).data.data;
const act = (what: string) => async (name: string): Promise<void> => { await api.post(`/models/local/${what}`, { name }); };
export const pullModel = act('pull');
export const cancelModelPull = act('cancel');
export const chooseLocalModel = act('use');
