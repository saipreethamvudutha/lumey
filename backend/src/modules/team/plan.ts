/**
 * Turning a model's proposal into a plan the platform is willing to run. Pure code.
 *
 * The model suggests; this file decides. Whatever comes back, the result has known
 * agents, no cycles, a bounded number of steps, and no two steps that change the same
 * file at the same time.
 */
import type { AgentSpecialty } from '@prisma/client';
import { CHARACTERS } from './lumeys';

export interface CrewMember {
  readonly agentId: string;
  readonly name: string;
  readonly slug: string;
  readonly title: string;
  readonly specialty: AgentSpecialty;
  readonly isLead: boolean;
  /** May change files. */
  readonly canWrite: boolean;
}

export interface PlannedStep {
  readonly key: string;
  readonly title: string;
  readonly brief: string;
  readonly agentId: string;
  readonly dependsOn: string[];
  readonly files: string[];
}

export interface Plan {
  readonly steps: PlannedStep[];
  /** What was wrong with the proposal and how it was put right. */
  readonly notes: string[];
}

export const MAX_STEPS = 6;

export const isTestFile = (f: string): boolean => /(?:^|\/)(?:[^/]+[._](?:test|spec)\.\w+|test_[^/]+\.py|tests?\/[^/]+)$/.test(f);

/** The same team in the same order, however it was put together. The order changes what a small model plans. */
export function rosterOrder<T extends { slug: string; name: string }>(crew: readonly T[]): T[] {
  const place = (c: T) => { const i = CHARACTERS.indexOf(c.slug); return i < 0 ? CHARACTERS.length : i; };
  return [...crew].sort((a, b) => place(a) - place(b) || a.name.localeCompare(b.name));
}

/** Members who can be given work: everyone who may write, and the lead only when nobody else can. */
export function workers(crew: readonly CrewMember[]): CrewMember[] {
  const others = crew.filter((c) => c.canWrite && !c.isLead);
  return others.length ? others : crew.filter((c) => c.canWrite);
}

const REVIEW_ORDER: AgentSpecialty[] = ['SECURITY', 'TESTING', 'DEBUGGING', 'ENGINEERING'];

/** Up to two reviewers who wrote none of the work. */
export function reviewers(crew: readonly CrewMember[], authors: ReadonlySet<string>): CrewMember[] {
  const free = crew.filter((c) => !authors.has(c.agentId));
  const ranked = REVIEW_ORDER.flatMap((s) => free.filter((c) => c.specialty === s));
  if (ranked.length) return ranked.slice(0, 2);
  return free.filter((c) => c.isLead).slice(0, 1);
}

const FIX_ORDER: AgentSpecialty[] = ['DEBUGGING', 'ENGINEERING', 'INFRASTRUCTURE', 'TESTING', 'DESIGN'];

/** Who fixes a problem that the checks or a reviewer found. */
export function fixer(crew: readonly CrewMember[]): CrewMember | null {
  const able = workers(crew);
  for (const s of FIX_ORDER) {
    const hit = able.find((c) => c.specialty === s);
    if (hit) return hit;
  }
  return able[0] ?? null;
}

export function planSchema(crew: readonly CrewMember[]): Record<string, unknown> {
  return {
    type: 'object',
    required: ['steps'],
    properties: {
      steps: {
        type: 'array', minItems: 1, maxItems: MAX_STEPS,
        items: {
          type: 'object',
          required: ['id', 'agent', 'title', 'instructions', 'files', 'depends_on'],
          properties: {
            id: { type: 'string' },
            agent: { type: 'string', enum: workers(crew).map((c) => c.slug) },
            title: { type: 'string' },
            instructions: { type: 'string' },
            files: { type: 'array', items: { type: 'string' } },
            depends_on: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    },
  };
}

const LONE: Partial<Record<AgentSpecialty, number>> = { ENGINEERING: 0, DEBUGGING: 1, INFRASTRUCTURE: 2, INTEGRATION: 3, DESIGN: 4, TESTING: 5 };

/** The plan used when the model gives nothing usable: one builder, then one tester. */
export function fallbackPlan(goal: string, crew: readonly CrewMember[]): PlannedStep[] {
  const able = [...workers(crew)].sort((a, b) => (LONE[a.specialty] ?? 9) - (LONE[b.specialty] ?? 9));
  if (!able.length) return [];
  const steps: PlannedStep[] = [{ key: 'build', title: 'Do the work', brief: goal, agentId: able[0].agentId, dependsOn: [], files: [] }];
  const tester = able.find((c) => c.specialty === 'TESTING' && c.agentId !== able[0].agentId);
  if (tester) steps.push({ key: 'test', title: 'Write tests for the change', brief: `Add tests that prove this goal is met: ${goal}`, agentId: tester.agentId, dependsOn: ['build'], files: [] });
  return steps;
}

const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim()) : []);

/** The first JSON object in a reply that may also hold prose or a code fence. */
export function extractJson(reply: string): unknown {
  const start = reply.indexOf('{');
  const end = reply.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(reply.slice(start, end + 1));
  } catch {
    return null;
  }
}

export function normalisePlan(raw: unknown, goal: string, crew: readonly CrewMember[]): Plan {
  const notes: string[] = [];
  const able = workers(crew);
  const bySlug = new Map(able.flatMap((c) => [[c.slug.toLowerCase(), c], [c.name.toLowerCase(), c]] as const));
  const proposed = (raw as { steps?: unknown } | null)?.steps;
  const items = Array.isArray(proposed) ? (proposed as Record<string, unknown>[]) : [];

  const steps: PlannedStep[] = [];
  const keyOf = new Map<string, string>(); // the model's id → ours
  const seen = new Set<string>();
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (steps.length === MAX_STEPS) {
      notes.push(`Kept the first ${MAX_STEPS} steps.`);
      break;
    }
    const title = text(item.title, 120);
    const brief = text(item.instructions, 2_000) || title;
    if (!title) continue;
    let who = bySlug.get(text(item.agent, 80).toLowerCase());
    if (!who) {
      who = able[0];
      if (!who) break;
      notes.push(`"${title}" named nobody on the team who can do it, so ${who.name} has it.`);
    }
    const same = `${who.agentId}|${title.toLowerCase()}`;
    const id = text(item.id, 60) || `step-${steps.length + 1}`;
    const key = `s${steps.length + 1}`;
    if (seen.has(same)) {
      notes.push(`Dropped a repeat of "${title}".`);
      continue;
    }
    seen.add(same);
    if (!keyOf.has(id)) keyOf.set(id, key);
    const files = [...new Set(list(item.files).map((f) => f.replace(/\\/g, '/').replace(/^\.\//, '')))].filter((f) => !f.startsWith('/') && !f.includes('..')).slice(0, 20);
    steps.push({ key, title, brief, agentId: who.agentId, dependsOn: list(item.depends_on), files });
  }

  if (!steps.length) {
    return { steps: fallbackPlan(goal, crew), notes: ['The proposed plan could not be used, so the standard one is in place.'] };
  }

  // Dependencies: only earlier steps count, which makes a cycle impossible.
  const order = new Map(steps.map((s, i) => [s.key, i]));
  const linked = steps.map((s, i) => {
    const deps = new Set<string>();
    for (const d of s.dependsOn) {
      const key = keyOf.get(d) ?? (order.has(d) ? d : undefined);
      if (key !== undefined && order.get(key)! < i) deps.add(key);
      else notes.push(`Ignored "${d.slice(0, 40)}" as something "${s.title}" waits for.`);
    }
    return { ...s, dependsOn: [...deps] };
  });

  // Two steps that touch the same file must not run side by side.
  for (let i = 1; i < linked.length; i++) {
    for (let j = 0; j < i; j++) {
      const shared = linked[i].files.find((f) => linked[j].files.includes(f));
      if (shared && !reaches(linked, i, linked[j].key)) {
        linked[i].dependsOn.push(linked[j].key);
        notes.push(`"${linked[i].title}" waits for "${linked[j].title}": both change ${shared}.`);
      }
    }
  }
  // Tests are written against finished code, whoever writes them. Without it the author
  // cannot run them, and small models then invent the missing file.
  const testers = new Set(crew.filter((c) => c.specialty === 'TESTING').map((c) => c.agentId));
  const testing = linked.map((s) => (s.files.length ? s.files.some(isTestFile) : testers.has(s.agentId)));
  for (let i = 1; i < linked.length; i++) {
    if (!testing[i]) continue;
    for (let j = 0; j < i; j++) {
      if (!testing[j] && !reaches(linked, i, linked[j].key)) linked[i].dependsOn.push(linked[j].key);
    }
  }
  return { steps: linked, notes };
}

function reaches(steps: readonly PlannedStep[], from: number, target: string): boolean {
  const byKey = new Map(steps.map((s) => [s.key, s]));
  const queue = [...steps[from].dependsOn];
  const done = new Set<string>();
  while (queue.length) {
    const k = queue.pop()!;
    if (k === target) return true;
    if (done.has(k)) continue;
    done.add(k);
    queue.push(...(byKey.get(k)?.dependsOn ?? []));
  }
  return false;
}

export interface Verdict {
  readonly verdict: 'approve' | 'request_changes' | 'none';
  readonly summary: string;
  readonly issues: string[];
}

export const REVIEW_SCHEMA: Record<string, unknown> = {
  type: 'object',
  required: ['verdict', 'summary', 'issues'],
  properties: {
    verdict: { type: 'string', enum: ['approve', 'request_changes'] },
    summary: { type: 'string' },
    issues: { type: 'array', items: { type: 'string' } },
  },
};

/** A verdict only when the reviewer clearly gave one. Anything else is "none", never an approval. */
export function parseVerdict(reply: string): Verdict {
  const v = extractJson(reply) as Record<string, unknown> | null;
  const issues = list(v?.issues).map((i) => i.slice(0, 500)).slice(0, 10);
  const summary = text(v?.summary, 1_000);
  if (v?.verdict === 'approve') return { verdict: 'approve', summary, issues };
  // Asking for changes without saying which gives nobody anything to do.
  if (v?.verdict === 'request_changes' && (issues.length || summary)) return { verdict: 'request_changes', summary, issues: issues.length ? issues : [summary] };
  return { verdict: 'none', summary: 'The reviewer gave no usable verdict.', issues: [] };
}
