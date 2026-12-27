import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createAgent, updateAgent, type Agent, type AgentInput, type Crew, type Specialty } from '@/api/crew';
import { listMcpServers } from '@/api/mcp';
import { listModelProviders } from '@/api/models';
import { Button, Field, Input, Modal, Select, Textarea } from '@/components/ui';
import { cn } from '@/lib/cn';
import { Lumey } from './Lumey';
import { ErrorNote, TOOL_LABEL } from './parts';

const SPECIALTY: Record<Specialty, string> = {
  COORDINATION: 'Coordination', ENGINEERING: 'Engineering', DEBUGGING: 'Bug hunting', DESIGN: 'Design', RESEARCH: 'Research', SECURITY: 'Security',
  INFRASTRUCTURE: 'Infrastructure', INTEGRATION: 'Integrations', TESTING: 'Testing', KNOWLEDGE: 'Documentation',
};
const COLORS = ['#5b8def', '#8b5cf6', '#f28c28', '#ec7fb0', '#22b3a4', '#e0565b', '#2f9bf4', '#5cb85c', '#d9a92f', '#a78bda', '#64748b'];

function Check({ checked, onChange, label, hint }: { checked: boolean; onChange: (on: boolean) => void; label: string; hint?: string }) {
  return (
    <label className="flex cursor-pointer items-start gap-2 text-sm text-content">
      <input type="checkbox" className="mt-1 accent-accent" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}{hint && <span className="block text-xs text-content-secondary">{hint}</span>}</span>
    </label>
  );
}

export function AgentEditor({ agent, crew, onClose }: { agent: Agent | null; crew: Crew; onClose: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState(() => ({
    name: agent?.name ?? '', character: agent?.character ?? 'byte', color: agent?.color ?? '#64748b', title: agent?.title ?? '', tagline: agent?.tagline ?? '',
    personality: agent?.personality ?? '', specialty: agent?.specialty ?? ('ENGINEERING' as Specialty), skills: (agent?.skills ?? []).join(', '), mcpServerIds: agent?.mcpServerIds ?? [],
    tools: agent ? agent.allowedTools ?? crew.tools : ['read_file', 'list_dir', 'grep', 'ask_human'], model: agent?.model ?? '', maxRunTokens: agent?.maxRunTokens?.toString() ?? '', enabled: agent?.enabled ?? true,
  }));
  const set = <K extends keyof typeof f>(key: K, value: (typeof f)[K]) => setF((x) => ({ ...x, [key]: value }));
  const toggle = (key: 'tools' | 'mcpServerIds', v: string, on: boolean) => setF((x) => ({ ...x, [key]: on ? [...x[key], v] : x[key].filter((y) => y !== v) }));
  const { data: mcp } = useQuery({ queryKey: ['mcp-servers'], queryFn: listMcpServers });
  const { data: providers } = useQuery({ queryKey: ['model-providers'], queryFn: listModelProviders, retry: false });
  const models = [...new Set([...(providers ?? []).filter((p) => p.configured && p.model).map((p) => p.model!), ...(f.model ? [f.model] : [])])];

  const save = useMutation({
    mutationFn: () => {
      const input: AgentInput & { name: string } = {
        name: f.name.trim(), character: f.character, color: f.color, title: f.title.trim() || SPECIALTY[f.specialty], tagline: f.tagline.trim(), personality: f.personality.trim(), specialty: f.specialty,
        skills: f.skills.split(',').map((s) => s.trim()).filter(Boolean), mcpServerIds: f.mcpServerIds,
        policy: { enabled: f.enabled, allowedTools: f.tools, model: f.model || null, maxRunTokens: f.maxRunTokens ? Number(f.maxRunTokens) : null },
      };
      return agent ? updateAgent(agent.id, input) : createAgent(input);
    },
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['crew'] }); onClose(); },
  });

  return (
    <Modal open onClose={onClose} size="lg" title={agent ? `Edit ${agent.name}` : 'New agent'} footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={() => save.mutate()} loading={save.isPending} disabled={!f.name.trim()}>{agent ? 'Save' : 'Create agent'}</Button></>}>
      <div className="space-y-5">
        <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
          <Lumey character={f.character} color={f.color} name={f.name || 'New agent'} size={132} />
          <div className="w-full space-y-3">
            <div role="radiogroup" aria-label="Character" className="grid grid-cols-5 gap-1">
              {crew.characters.map((c) => (
                <button key={c} type="button" role="radio" aria-checked={f.character === c} aria-label={c} onClick={() => set('character', c)} className={cn('flex justify-center rounded-lg border p-1', f.character === c ? 'border-accent bg-accent-soft' : 'border-transparent hover:bg-surface-muted')}>
                  <Lumey character={c} color={f.color} name={c} size={46} decorative />
                </button>
              ))}
            </div>
            <div role="radiogroup" aria-label="Color" className="flex flex-wrap gap-1.5">
              {COLORS.map((c) => <button key={c} type="button" role="radio" aria-checked={f.color === c} aria-label={c} onClick={() => set('color', c)} style={{ background: c }} className={cn('h-6 w-6 rounded-full border-2', f.color === c ? 'border-content' : 'border-transparent')} />)}
            </div>
          </div>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name" required><Input value={f.name} maxLength={40} onChange={(e) => set('name', e.target.value)} /></Field>
          <Field label="Job title"><Input value={f.title} maxLength={60} placeholder={SPECIALTY[f.specialty]} onChange={(e) => set('title', e.target.value)} /></Field>
          <Field label="Good at" hint="Decides which kind of work it is given."><Select value={f.specialty} onChange={(e) => set('specialty', e.target.value as Specialty)}>{Object.entries(SPECIALTY).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></Field>
          <Field label="Skills" hint="Separate with commas."><Input value={f.skills} onChange={(e) => set('skills', e.target.value)} /></Field>
        </div>
        <Field label="Personality and working style" hint="Added to its instructions. It cannot give the agent more permissions."><Textarea rows={3} maxLength={2000} value={f.personality} onChange={(e) => set('personality', e.target.value)} /></Field>
        <fieldset>
          <legend className="mb-2 text-sm font-medium text-content">What it may do</legend>
          <div className="grid gap-2 sm:grid-cols-2">{crew.tools.map((t) => <Check key={t} label={TOOL_LABEL[t] ?? t} checked={f.tools.includes(t)} onChange={(on) => toggle('tools', t, on)} />)}</div>
        </fieldset>
        <fieldset>
          <legend className="mb-2 text-sm font-medium text-content">Connections it may use</legend>
          {mcp?.servers.length ? <div className="grid gap-2 sm:grid-cols-2">{mcp.servers.map((s) => <Check key={s.id} label={s.name} hint={`${s.tools.filter((t) => t.enabled).length} tools`} checked={f.mcpServerIds.includes(s.id)} onChange={(on) => toggle('mcpServerIds', s.id, on)} />)}</div>
            : <p className="text-sm text-content-secondary">None yet. Add one under Connections.</p>}
        </fieldset>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Model"><Select value={f.model} onChange={(e) => set('model', e.target.value)}><option value="">Same as the workspace</option>{models.map((m) => <option key={m} value={m}>{m}</option>)}</Select></Field>
          <Field label="Token limit for one run" hint="Empty means the normal limit."><Input type="number" min={1000} value={f.maxRunTokens} onChange={(e) => set('maxRunTokens', e.target.value)} /></Field>
        </div>
        <Check label="On duty" hint="An agent that is off duty gets no work, and work in progress stops." checked={f.enabled} onChange={(on) => set('enabled', on)} />
        <ErrorNote error={save.error} fallback="Could not save this agent." />
      </div>
    </Modal>
  );
}
