/**
 * What this computer can run, and setting a local model up. Only facts the machine or the
 * model server reports; when something cannot be measured it says so instead of guessing.
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import { promisify } from 'node:util';
import { ConflictError, ValidationError } from '../../utils/errors';
import { endpointFor } from './runtime/model/modelHealth';
import { ollamaRoot } from './runtime/model/modelRuntime';

const GB = 1e9;
const run = promisify(execFile);

export interface Hardware {
  readonly os: string;
  readonly cpu: string;
  readonly cores: number;
  readonly memoryGb: number;
  readonly freeMemoryGb: number;
  readonly gpu: { readonly name: string; readonly memoryGb: number; readonly freeGb: number | null } | null;
  /** Apple Silicon: the processor and graphics share one memory. */
  readonly unified: boolean;
}

const gb = (bytes: number): number => Math.round((bytes / GB) * 10) / 10;

export function parseNvidiaSmi(out: string): Hardware['gpu'] {
  const cards = out.trim().split('\n').flatMap((line) => {
    const [name, total, free] = line.split(',').map((x) => x.trim());
    return Number(total) > 0 ? [{ name, memoryGb: gb(Number(total) * 1_048_576), freeGb: Number.isFinite(Number(free)) ? gb(Number(free) * 1_048_576) : null }] : [];
  });
  return cards.sort((a, b) => b.memoryGb - a.memoryGb)[0] ?? null;
}

async function amdGpu(): Promise<Hardware['gpu']> {
  for (const card of ['card0', 'card1']) {
    const read = (f: string) => readFile(`/sys/class/drm/${card}/device/${f}`, 'utf8').then(Number);
    try {
      const [total, used] = await Promise.all([read('mem_info_vram_total'), read('mem_info_vram_used')]);
      if (total > 0) return { name: 'AMD graphics', memoryGb: gb(total), freeGb: gb(total - used) };
    } catch {
      // not an AMD card
    }
  }
  return null;
}

export async function detectHardware(): Promise<Hardware> {
  const unified = process.platform === 'darwin' && process.arch === 'arm64';
  let gpu: Hardware['gpu'] = null;
  if (!unified) {
    gpu = await run('nvidia-smi', ['--query-gpu=name,memory.total,memory.free', '--format=csv,noheader,nounits'], { timeout: 4_000, windowsHide: true }).then((r) => parseNvidiaSmi(r.stdout), () => null);
    if (!gpu && process.platform === 'linux') gpu = await amdGpu();
  }
  const cpus = os.cpus();
  return { os: `${os.type()} ${os.release()}`, cpu: cpus[0]?.model.trim() ?? 'unknown', cores: cpus.length, memoryGb: gb(os.totalmem()), freeMemoryGb: gb(os.freemem()), gpu, unified };
}

export type Fit = 'fast' | 'slow' | 'too-big';

/** Room for the conversation and the runtime itself, on top of the model's weights. */
const OVERHEAD_GB = 2;

/** Pure arithmetic: will a model of this size run here, and at what speed. */
export function fitOf(sizeGb: number, hw: Pick<Hardware, 'memoryGb' | 'gpu' | 'unified'>): Fit {
  const need = sizeGb + OVERHEAD_GB;
  const fast = hw.unified ? hw.memoryGb * 0.7 : hw.gpu?.memoryGb ?? 0;
  if (need <= fast) return 'fast';
  return need <= hw.memoryGb * 0.6 + (hw.unified ? 0 : fast) ? 'slow' : 'too-big';
}

/**
 * Models that can call tools, smallest first. Sizes are the download sizes published by the
 * Ollama library (checked 2026-12-27). "tested" means Lumey's own benchmark was run with it.
 */
export const CATALOG = [
  { name: 'granite4:micro-h', sizeGb: 1.9, note: 'Smallest. Simple edits only.', tested: false },
  { name: 'qwen3:4b', sizeGb: 2.5, note: 'Small general model.', tested: false },
  { name: 'granite4:tiny-h', sizeGb: 4.2, note: 'Quick on a laptop, holds long conversations.', tested: true },
  { name: 'qwen3:8b', sizeGb: 5.2, note: 'General model that reasons before it answers.', tested: false },
  { name: 'qwen3:14b', sizeGb: 9.3, note: 'A step up in quality for 12 GB of graphics memory.', tested: false },
  { name: 'gpt-oss:20b', sizeGb: 13.8, note: 'Strong general model for 16 GB.', tested: false },
  { name: 'qwen3-coder:30b', sizeGb: 18.6, note: 'Made for coding agents. Wants 24 GB.', tested: false },
  { name: 'gpt-oss:120b', sizeGb: 65.4, note: 'For a server or a large Mac.', tested: false },
] as const;

export interface InstalledModel {
  readonly name: string;
  readonly sizeGb: number;
  readonly fit: Fit;
  readonly supportsTools: boolean | null;
  readonly loaded: { readonly gpuPercent: number } | null;
}

export interface Pull {
  readonly name: string;
  readonly status: string;
  readonly percent: number | null;
  readonly state: 'running' | 'done' | 'failed' | 'cancelled';
}

const pulls = new Map<string, { view: Pull; abort: AbortController }>();

const rootFor = (env: NodeJS.ProcessEnv): string => ollamaRoot(endpointFor('LOCAL', env).baseUrl ?? 'http://127.0.0.1:11434');

async function ask<T>(url: string, init: RequestInit = {}, ms = 5_000): Promise<T> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
  if (!res.ok) throw new Error(`status ${res.status}`);
  return (await res.json()) as T;
}

export async function localModels(env: NodeJS.ProcessEnv) {
  const root = rootFor(env);
  const hardware = await detectHardware();
  let version: string | null = null;
  let installed: InstalledModel[] = [];
  try {
    const [v, tags, ps] = await Promise.all([
      ask<{ version?: string }>(`${root}/api/version`),
      ask<{ models?: { name: string; size: number; remote_host?: string }[] }>(`${root}/api/tags`),
      ask<{ models?: { name: string; size: number; size_vram?: number }[] }>(`${root}/api/ps`),
    ]);
    version = v.version ?? null;
    // A model with a remote host only looks local: Ollama would send the work to its cloud.
    installed = await Promise.all((tags.models ?? []).filter((m) => !m.remote_host).map(async (m) => {
      const about = await ask<{ capabilities?: string[] }>(`${root}/api/show`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: m.name }) }).catch(() => null);
      const live = ps.models?.find((x) => x.name === m.name);
      return { name: m.name, sizeGb: gb(m.size), fit: fitOf(m.size / GB, hardware), supportsTools: about?.capabilities ? about.capabilities.includes('tools') : null, loaded: live?.size ? { gpuPercent: Math.round(((live.size_vram ?? 0) / live.size) * 100) } : null };
    }));
  } catch {
    // Not running, or not Ollama: the page then says how to start it.
  }
  const has = (name: string) => installed.some((m) => m.name === name || m.name.endsWith(`/${name}`));
  const catalog = CATALOG.map((m) => ({ ...m, fit: fitOf(m.sizeGb, hardware), installed: has(m.name) }));
  // The largest that runs fast; without a usable graphics card, the smallest that runs at all.
  const best = [...catalog].reverse().find((m) => m.fit === 'fast') ?? catalog.find((m) => m.fit === 'slow') ?? null;
  const usable = installed.filter((m) => m.supportsTools && m.fit !== 'too-big');
  return {
    hardware, ollama: { url: root, version }, installed, catalog,
    recommended: best?.name ?? null,
    /** Ready to use without downloading anything. */
    ready: usable.sort((a, b) => Number(b.fit === 'fast') - Number(a.fit === 'fast') || b.sizeGb - a.sizeGb)[0]?.name ?? null,
    pulls: [...pulls.values()].map((p) => p.view),
    using: env.LUMEY_LOCAL_MODEL ?? null,
  };
}

/** `name`, `name:tag` or `owner/name:tag`: letters, digits, dots, dashes and underscores. */
const isModelName = (name: string): boolean => name.length <= 200 && name.split(/[/:]/).every((part) => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(part));

/** Start a download on the model server. Only ever called because a person pressed the button. */
export async function startPull(name: string, env: NodeJS.ProcessEnv): Promise<Pull> {
  if (!isModelName(name)) throw new ValidationError('That is not a model name.');
  if (/[:-]cloud$/.test(name)) throw new ValidationError('That model runs in the cloud, not on this computer.');
  if ([...pulls.values()].some((p) => p.view.state === 'running')) throw new ConflictError('Another model is still downloading.');
  const abort = new AbortController();
  const entry = { view: { name, status: 'Starting', percent: null, state: 'running' } as Pull, abort };
  pulls.set(name, entry);
  void (async () => {
    try {
      const res = await fetch(`${rootFor(env)}/api/pull`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: name }), signal: abort.signal });
      if (!res.ok || !res.body) throw new Error(`The model server answered ${res.status}.`);
      let rest = '';
      let ok = false;
      const layers = new Map<string, [number, number]>();
      const decoder = new TextDecoder();
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        rest += decoder.decode(chunk, { stream: true });
        const lines = rest.split('\n');
        rest = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const e = JSON.parse(line) as { status?: string; error?: string; digest?: string; total?: number; completed?: number };
          if (e.error) throw new Error(e.error);
          if (e.digest && e.total) layers.set(e.digest, [e.completed ?? 0, e.total]);
          const [done, total] = [...layers.values()].reduce((a, b) => [a[0] + b[0], a[1] + b[1]], [0, 0]);
          ok = e.status === 'success';
          entry.view = { name, status: e.digest ? 'Downloading' : e.status ?? '', percent: total ? Math.floor((done / total) * 100) : null, state: 'running' };
        }
      }
      if (!ok) throw new Error('The download ended early.');
      entry.view = { name, status: 'Installed', percent: 100, state: 'done' };
    } catch (err) {
      entry.view = abort.signal.aborted ? { ...entry.view, status: 'Cancelled', state: 'cancelled' } : { ...entry.view, status: err instanceof Error ? err.message : String(err), state: 'failed' };
    }
  })();
  return entry.view;
}

export function cancelPull(name: string): void {
  pulls.get(name)?.abort.abort();
}
