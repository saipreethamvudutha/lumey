import { useState } from 'react';
import { Bot, Plus, Trash2, Wrench, Cpu, Power } from 'lucide-react';
import { useAgentSkills, useCreateSkill, useUpdateSkill, useDeleteSkill } from '@/hooks/useAgentSkills';
import type { AgentSkill } from '@/api/agentSkills';
import { Button, Input, Textarea, Field, useConfirm } from '@/components/ui';
import { cn } from '@/lib/cn';

/**
 * The agent crew — reusable skill packs (persona + tool subset + model) an
 * operator defines, then routes tasks to. A skill shapes HOW an agent works a
 * task: its voice/priorities (persona), what it may touch (tool subset,
 * intersected with policy + autonomy), and which model it prefers.
 *
 * Two panes: the crew roster on the left, an editor on the right. Mutations are
 * SUPER_ADMIN (the API 403s others).
 */
type Draft = {
  name: string;
  description: string;
  persona: string;
  allowedTools: string; // comma-separated in the form; '' = all tools
  model: string;
  enabled: boolean;
};

const EMPTY_DRAFT: Draft = { name: '', description: '', persona: '', allowedTools: '', model: '', enabled: true };

function toDraft(s: AgentSkill): Draft {
  return {
    name: s.name,
    description: s.description ?? '',
    persona: s.persona,
    allowedTools: (s.allowedTools ?? []).join(', '),
    model: s.model ?? '',
    enabled: s.enabled,
  };
}

function toInput(d: Draft) {
  const tools = d.allowedTools.split(',').map((t) => t.trim()).filter(Boolean);
  return {
    name: d.name.trim(),
    description: d.description.trim() || null,
    persona: d.persona,
    allowedTools: tools.length ? tools : null,
    model: d.model.trim() || null,
    enabled: d.enabled,
  };
}

export function SkillsPage() {
  const { data: skills, isLoading } = useAgentSkills();
  const createSkill = useCreateSkill();
  const updateSkill = useUpdateSkill();
  const deleteSkill = useDeleteSkill();
  const confirm = useConfirm();

  // null = the "new skill" form; otherwise editing an existing skill id.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = skills?.find((s) => s.id === selectedId) ?? null;
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  // Surfaced inline so a failed save/delete (e.g. 403 for a non-SUPER_ADMIN,
  // validation, network) isn't a silent no-op that looks like success.
  const [error, setError] = useState<string | null>(null);

  const errMsg = (e: unknown): string => {
    const r = (e as { response?: { data?: { error?: { message?: string } | string } } })?.response?.data?.error;
    return (typeof r === 'object' ? r?.message : r) || (e instanceof Error ? e.message : 'Something went wrong.');
  };

  const startNew = () => { setSelectedId(null); setDraft(EMPTY_DRAFT); setError(null); };
  const startEdit = (s: AgentSkill) => { setSelectedId(s.id); setDraft(toDraft(s)); setError(null); };

  const save = async () => {
    if (!draft.name.trim() || !draft.persona.trim()) return;
    setError(null);
    try {
      if (selectedId) {
        await updateSkill.mutateAsync({ id: selectedId, input: toInput(draft) });
      } else {
        const created = await createSkill.mutateAsync(toInput(draft));
        setSelectedId(created.id);
      }
    } catch (e) {
      setError(errMsg(e));
    }
  };

  const remove = async (s: AgentSkill) => {
    const ok = await confirm({
      title: `Delete "${s.name}"?`,
      body: 'Tasks routed to this skill will fall back to the default agent. This cannot be undone.',
      confirmLabel: 'Delete skill',
      tone: 'danger',
    });
    if (!ok) return;
    setError(null);
    try {
      await deleteSkill.mutateAsync(s.id);
      if (selectedId === s.id) startNew();
    } catch (e) {
      setError(errMsg(e));
    }
  };

  const saving = createSkill.isPending || updateSkill.isPending;

  return (
    <div className="mx-auto max-w-6xl px-4 py-6">
      <header className="mb-5 flex items-center gap-3">
        <div className="grid h-9 w-9 place-items-center rounded-lg bg-violet-100 text-violet-700 dark:bg-violet-500/20 dark:text-violet-300">
          <Bot size={18} />
        </div>
        <div>
          <h1 className="text-lg font-semibold text-content">Agent crew</h1>
          <p className="text-[12.5px] text-content-secondary">
            Skill packs — persona + tool subset + model. Route a task to a skill to give it a specialist.
          </p>
        </div>
      </header>

      <div className="grid grid-cols-1 gap-5 md:grid-cols-[280px_1fr]">
        {/* Roster */}
        <aside className="space-y-2">
          <Button variant="secondary" size="sm" className="w-full justify-center" leadingIcon={<Plus size={14} />} onClick={startNew}>
            New skill
          </Button>
          {isLoading ? (
            <p className="py-6 text-center text-[12px] text-content-muted">Loading crew…</p>
          ) : !skills?.length ? (
            <p className="rounded-md border border-dashed border-line py-6 text-center text-[12px] text-content-muted">
              No skills yet — create your first crew member.
            </p>
          ) : (
            <ul className="space-y-1.5">
              {skills.map((s) => (
                <li key={s.id}>
                  <button
                    onClick={() => startEdit(s)}
                    className={cn(
                      'w-full rounded-md border px-3 py-2 text-left transition-colors',
                      selectedId === s.id ? 'border-accent bg-accent-soft/40' : 'border-line hover:bg-surface-muted',
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-[13px] font-medium text-content">{s.name}</span>
                      {!s.enabled && <span className="shrink-0 rounded bg-surface-muted px-1 text-[9px] font-semibold uppercase text-content-muted">off</span>}
                    </div>
                    {s.description && <p className="mt-0.5 line-clamp-1 text-[11px] text-content-secondary">{s.description}</p>}
                    <div className="mt-1 flex items-center gap-2 text-[10px] text-content-muted">
                      {s.model && <span className="inline-flex items-center gap-0.5"><Cpu size={9} />{s.model}</span>}
                      <span className="inline-flex items-center gap-0.5"><Wrench size={9} />{s.allowedTools ? `${s.allowedTools.length} tools` : 'all tools'}</span>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </aside>

        {/* Editor */}
        <section className="rounded-lg border border-line bg-surface p-4">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-[13px] font-semibold text-content">{selectedId ? 'Edit skill' : 'New skill'}</h2>
            {selected && (
              <button
                onClick={() => remove(selected)}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-rose-600 hover:underline dark:text-rose-400"
              >
                <Trash2 size={12} /> Delete
              </button>
            )}
          </div>

          <div className="space-y-3">
            <Field label="Name">
              <Input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="Backend Fixer" />
            </Field>
            <Field label="Description" hint="One line — what this crew member is for.">
              <Input value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} placeholder="Fixes backend bugs with tests" />
            </Field>
            <Field label="Persona" hint="Appended to the run's system prompt — voice, priorities, house style.">
              <Textarea
                rows={5}
                value={draft.persona}
                onChange={(e) => setDraft({ ...draft, persona: e.target.value })}
                placeholder="You are a meticulous backend engineer. Prefer small, well-tested changes. Always run the test suite before finishing…"
              />
            </Field>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Tool subset" hint="Comma-separated. Blank = all the agent's tools. Only ever narrows.">
                <Input value={draft.allowedTools} onChange={(e) => setDraft({ ...draft, allowedTools: e.target.value })} placeholder="read_file, write_file, run_tests" />
              </Field>
              <Field label="Preferred model" hint="Overrides the agent policy's model. Blank = policy default.">
                <Input value={draft.model} onChange={(e) => setDraft({ ...draft, model: e.target.value })} placeholder="claude-opus-4-8" />
              </Field>
            </div>
            <label className="flex items-center gap-2 text-[12px] text-content-secondary">
              <input type="checkbox" checked={draft.enabled} onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })} />
              <Power size={13} /> Enabled (a disabled skill pauses without unrouting its tasks)
            </label>

            {error && (
              <p className="rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11.5px] text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-400">
                {error}
              </p>
            )}
            <div className="flex items-center gap-2 pt-1">
              <Button onClick={save} disabled={saving || !draft.name.trim() || !draft.persona.trim()}>
                {saving ? 'Saving…' : selectedId ? 'Save changes' : 'Create skill'}
              </Button>
              {selectedId && <Button variant="ghost" onClick={startNew}>Cancel</Button>}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
