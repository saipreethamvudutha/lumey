import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Cpu, Download, MemoryStick, MonitorCog, RefreshCw } from 'lucide-react';
import { cancelModelPull, chooseLocalModel, getLocalModels, pullModel, type Fit } from '@/api/localModels';
import { Button } from '@/components/ui';
import { cn } from '@/lib/cn';
import { useAuthStore } from '@/stores/authStore';
import { ErrorNote } from './parts';

const FIT: Record<Fit, { label: string; tone: string }> = {
  fast: { label: 'Runs fast here', tone: 'text-emerald-700 dark:text-emerald-400' },
  slow: { label: 'Runs, but slowly', tone: 'text-amber-700 dark:text-amber-400' },
  'too-big': { label: 'Too big for this computer', tone: 'text-content-secondary' },
};

/** What this computer can run, and one click to use or download a model. */
export function LocalModelSetup() {
  const qc = useQueryClient();
  const isTop = useAuthStore((s) => s.user?.role === 'SUPER_ADMIN');
  const [all, setAll] = useState(false);
  const { data, error, refetch, isFetching } = useQuery({ queryKey: ['local-models'], queryFn: getLocalModels, refetchInterval: (q) => (q.state.data?.pulls.some((p) => p.state === 'running') ? 1_000 : false) });
  const refresh = () => { for (const k of ['local-models', 'model-providers', 'setup-readiness']) void qc.invalidateQueries({ queryKey: [k] }); };
  const use = useMutation({ mutationFn: chooseLocalModel, onSuccess: refresh });
  const pull = useMutation({ mutationFn: pullModel, onSuccess: refresh });
  const stop = useMutation({ mutationFn: cancelModelPull, onSuccess: refresh });

  if (error) return <ErrorNote error={error} fallback="Could not look at this computer." />;
  if (!data) return <div className="h-40 animate-pulse rounded-xl bg-surface-muted motion-reduce:animate-none" />;
  const { hardware: hw, ollama, installed, catalog, recommended, using, pulls } = data;
  const running = pulls.find((p) => p.state === 'running');
  const offered = catalog.filter((m) => !m.installed && (all || m.fit !== 'too-big'));

  return (
    <section aria-labelledby="local-setup" className="rounded-xl border border-line bg-surface p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="local-setup" className="text-base font-semibold text-content">Models on this computer</h2>
        <Button className="ml-auto" size="sm" variant="ghost" leadingIcon={<RefreshCw size={13} />} loading={isFetching && !running} onClick={() => void refetch()}>Look again</Button>
      </div>
      <ul className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-sm text-content-secondary">
        <li className="flex items-center gap-1.5"><Cpu size={14} />{hw.cpu}, {hw.cores} threads</li>
        <li className="flex items-center gap-1.5"><MemoryStick size={14} />{hw.memoryGb} GB memory{hw.unified ? ', shared with graphics' : ''}</li>
        <li className="flex items-center gap-1.5"><MonitorCog size={14} />{hw.gpu ? `${hw.gpu.name}, ${hw.gpu.memoryGb} GB` : hw.unified ? 'Apple graphics' : 'No graphics card found, so models run on the processor'}</li>
      </ul>

      {!ollama.version ? (
        <div className="mt-4 rounded-lg bg-surface-muted p-3 text-sm text-content">
          <p className="font-medium">No model server answered at {ollama.url}.</p>
          <p className="mt-1 text-content-secondary">Install Ollama from ollama.com and start it, then press Look again. llama.cpp, MLX, LM Studio and vLLM work too: enter their address on the Gateway page.</p>
        </div>
      ) : (
        <>
          <h3 className="mt-4 text-sm font-medium text-content">Installed</h3>
          {installed.length ? (
            <ul className="mt-1 divide-y divide-line">{installed.map((m) => (
              <li key={m.name} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
                <span className="font-mono text-content">{m.name}</span><span className="text-content-secondary">{m.sizeGb} GB</span><span className={FIT[m.fit].tone}>{FIT[m.fit].label}</span>
                {m.supportsTools === false && <span className="text-amber-700 dark:text-amber-400">Cannot use tools</span>}
                {m.loaded && <span className="text-content-secondary">Loaded, {m.loaded.gpuPercent}% on graphics</span>}
                <span className="ml-auto">{using === m.name ? <span className="inline-flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-400"><CheckCircle2 size={14} />In use</span>
                  : <Button size="sm" variant="secondary" disabled={!isTop || m.supportsTools === false} loading={use.isPending && use.variables === m.name} onClick={() => use.mutate(m.name)}>Use</Button>}</span>
              </li>))}</ul>
          ) : <p className="mt-1 text-sm text-content-secondary">None yet. Download one below.</p>}

          <h3 className="mt-4 text-sm font-medium text-content">Available to download</h3>
          <ul className="mt-1 divide-y divide-line">{offered.map((m) => {
            const p = pulls.find((x) => x.name === m.name);
            return (
              <li key={m.name} className="py-2 text-sm">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="font-mono text-content">{m.name}</span><span className="text-content-secondary">{m.sizeGb} GB</span><span className={FIT[m.fit].tone}>{FIT[m.fit].label}</span>
                  {m.name === recommended && <span className="rounded-full bg-accent-soft px-2 text-xs font-medium text-accent">Best fit</span>}
                  <span className="ml-auto">{p?.state === 'running' ? <Button size="sm" variant="ghost" onClick={() => stop.mutate(m.name)}>Cancel</Button>
                    : <Button size="sm" variant="secondary" leadingIcon={<Download size={13} />} disabled={!isTop || !!running} loading={pull.isPending && pull.variables === m.name} onClick={() => pull.mutate(m.name)}>Download</Button>}</span>
                </div>
                <p className="text-content-secondary">{m.note}{m.tested ? ' Tested with Lumey.' : ''}</p>
                {p && p.state !== 'done' && <div className="mt-1.5">
                  {p.state === 'running' && <div role="progressbar" aria-label={`Downloading ${m.name}`} aria-valuenow={p.percent ?? 0} aria-valuemin={0} aria-valuemax={100} className="h-1.5 overflow-hidden rounded-full bg-surface-muted"><div className="h-full bg-accent transition-[width]" style={{ width: `${p.percent ?? 2}%` }} /></div>}
                  <p className={cn('mt-1 text-xs', p.state === 'failed' ? 'text-rose-600 dark:text-rose-400' : 'text-content-secondary')}>{p.status}{p.percent !== null && p.state === 'running' ? ` ${p.percent}%` : ''}</p></div>}
              </li>);
          })}</ul>
          <button type="button" className="mt-1 text-sm font-medium text-accent hover:underline" onClick={() => setAll((x) => !x)}>{all ? 'Hide models that are too big' : 'Show every model'}</button>
          <p className="mt-2 text-xs text-content-secondary">Downloads come from the Ollama library to the computer Ollama runs on. Speed is worked out from size and memory, not measured.</p>
        </>
      )}
      {!isTop && <p className="mt-2 text-sm text-content-secondary">Only a super admin can choose or download models.</p>}
      <ErrorNote error={use.error ?? pull.error ?? stop.error} fallback="That did not work." />
    </section>
  );
}
