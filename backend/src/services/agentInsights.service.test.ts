import '../test/prismaMock';
import { describe, expect, it } from 'vitest';
import { adviceFor, type AgentInsight } from './agentInsights.service';

const base: AgentInsight = {
  agentId: 'a', name: 'Byte', character: 'byte', color: '#000', owner: { id: 'k', name: 'Kim' }, runs: 10, delivered: 9, failed: 1, cancelled: 0, active: 0, rate: 0.9, autonomous: 0,
  tokens: 0, medianSeconds: null, toolCalls: 0, toolFailures: 0, blocked: 0, securityFindings: 0, questions: 0, approvals: { asked: 0, approved: 0, rejected: 0 },
  mission: { steps: 0, retried: 0, reviews: 0, changesRequested: 0 }, cardMoves: 0, tools: [], models: [],
};
const kinds = (over: Partial<AgentInsight>) => adviceFor({ ...base, ...over }).map((a) => a.kind);

describe('adviceFor', () => {
  it('has nothing to say about an agent that does well', () => expect(kinds({})).toEqual([]));
  it('waits for enough runs before judging', () => {
    expect(kinds({ delivered: 0, failed: 3, rate: 0 })).toEqual([]);
    expect(kinds({ delivered: 1, failed: 4, rate: 0.2 })).toEqual(['quality']);
  });
  it('compares models only when both were really tried', () => {
    const models = [{ model: 'good', runs: 6, delivered: 6, failed: 0 }, { model: 'bad', runs: 6, delivered: 2, failed: 4 }];
    expect(kinds({ models })).toEqual(['model']);
    expect(kinds({ models: [models[0], { ...models[1], runs: 2, delivered: 0, failed: 2 }] })).toEqual([]);
  });
  it('names the tool that fails, and gives the counts it is based on', () => {
    const [a] = adviceFor({ ...base, tools: [{ tool: 'edit_file', calls: 10, failed: 4, avgMs: 3 }] });
    expect(a).toMatchObject({ kind: 'tool', evidence: '4 of 10 calls failed' });
    expect(a.text).toContain('edit_file');
  });
});
