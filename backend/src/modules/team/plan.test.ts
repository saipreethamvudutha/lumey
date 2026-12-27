import { describe, expect, it } from 'vitest';
import { normalisePlan, parseVerdict, reviewers, type CrewMember, rosterOrder } from './plan';

const member = (slug: string, specialty: CrewMember['specialty'], more: Partial<CrewMember> = {}): CrewMember => ({ agentId: `id-${slug}`, name: slug, slug, title: slug, specialty, isLead: false, canWrite: true, ...more });
const CREW = [member('bloop', 'COORDINATION', { isLead: true, canWrite: false }), member('byte', 'ENGINEERING'), member('glitch', 'DEBUGGING'), member('dotty', 'TESTING'), member('bonk', 'SECURITY', { canWrite: false })];
const step = (id: string, agent: string, files: string[], depends_on: string[] = []) => ({ id, agent, title: `Step ${id}`, instructions: 'Do it', files, depends_on });
const plan = (...steps: object[]) => normalisePlan({ steps }, 'the goal', CREW);
const waits = (p: ReturnType<typeof plan>) => Object.fromEntries(p.steps.map((s) => [s.key, s.dependsOn]));

describe('normalisePlan', () => {
  it('makes tests wait for the code, whoever writes them', () => {
    expect(waits(plan(step('a', 'byte', ['a.js']), step('b', 'glitch', ['a.test.js']), step('c', 'byte', ['package.json'])))).toEqual({ s1: [], s2: ['s1'], s3: [] });
    expect(waits(plan(step('a', 'byte', ['a.js']), step('b', 'byte', ['b.js']), step('t', 'dotty', [], ['a'])))).toEqual({ s1: [], s2: [], s3: ['s1', 's2'] });
  });

  it('leaves tests first when the plan puts them first', () => {
    expect(waits(plan(step('t', 'dotty', ['a.test.js']), step('a', 'byte', ['a.js'], ['t'])))).toEqual({ s1: [], s2: ['s1'] });
  });

  it('never lets two steps change one file at the same time, and never makes a circle', () => {
    expect(waits(plan(step('a', 'byte', ['x.js'], ['b']), step('b', 'glitch', ['x.js'], ['a'])))).toEqual({ s1: [], s2: ['s1'] });
  });

  it('gives work only to people on the team who may do it, within the size limit, inside the project', () => {
    const p = plan(...Array.from({ length: 9 }, (_, i) => step(`n${i}`, i ? 'bonk' : 'nobody', ['../../etc/passwd', '/etc/hosts', `f${i}.js`])));
    expect(p.steps).toHaveLength(6);
    expect(new Set(p.steps.map((s) => s.agentId))).toEqual(new Set(['id-byte']));
    expect(p.steps[0].files).toEqual(['f0.js']);
  });

  it('falls back to building and testing when the answer is unusable', () => {
    for (const raw of [null, {}, { steps: 'x' }, { steps: [null, {}] }]) expect(normalisePlan(raw, 'the goal', CREW).steps.map((s) => s.key)).toEqual(['build', 'test']);
  });
});

describe('review', () => {
  it('is never done by someone who wrote the work', () => {
    expect(reviewers(CREW, new Set(['id-bonk', 'id-dotty'])).map((r) => r.slug)).toEqual(['glitch', 'byte']);
  });

  it('counts only a clear yes as approval', () => {
    expect(parseVerdict('{"verdict":"approve","summary":"ok","issues":[]}').verdict).toBe('approve');
    for (const reply of ['Looks good, approve!', '{"verdict":"approved"}', '{"verdict":"request_changes","issues":[],"summary":""}', '']) expect(parseVerdict(reply).verdict).toBe('none');
  });
});

it('orders a team the same way however it was put together', () => {
  const c = (slug: string, name = slug) => ({ slug, name });
  const order = (...x: { slug: string; name: string }[]) => rosterOrder(x).map((y) => y.name);
  expect(order(c('dotty'), c('my-b', 'B'), c('byte'), c('my-a', 'A'), c('bloop'))).toEqual(['bloop', 'byte', 'dotty', 'A', 'B']);
  expect(order(c('bloop'), c('dotty'), c('byte'), c('my-a', 'A'), c('my-b', 'B'))).toEqual(['bloop', 'byte', 'dotty', 'A', 'B']);
});
