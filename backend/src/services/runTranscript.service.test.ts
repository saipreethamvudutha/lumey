import './../test/prismaMock';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import { saveTranscript, getTranscript, appendClarificationAnswer, pendingParkCalls } from './runTranscript.service';
import type { ChatMessage } from '../modules/agent-runtime/runtime/model/types';

const messages: ChatMessage[] = [
  { role: 'user', content: 'Build login' },
  { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' }] as never },
  { role: 'tool', content: 'ok', toolCallId: 'c1', name: 'bash' },
];

const snapshot = {
  messages,
  turns: 2,
  revisions: 1,
  usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
};

beforeEach(() => vi.clearAllMocks());

describe('saveTranscript', () => {
  it('upserts the run\'s single transcript row with messages + flattened counters', async () => {
    prismaMock.runTranscript.upsert.mockResolvedValue({} as never);
    await saveTranscript('r1', snapshot);

    const call = prismaMock.runTranscript.upsert.mock.calls[0][0] as any;
    expect(call.where).toEqual({ runId: 'r1' });
    // Both create + update carry the same current state (idempotent write-through).
    for (const branch of [call.create, call.update]) {
      expect(branch.turns).toBe(2);
      expect(branch.revisions).toBe(1);
      expect(branch.inputTokens).toBe(100);
      expect(branch.outputTokens).toBe(40);
      expect(branch.totalTokens).toBe(140);
      expect(branch.messages).toBe(messages);
    }
    expect(call.create.runId).toBe('r1');
  });
});

describe('getTranscript', () => {
  it('returns null when the loop never wrote a transcript', async () => {
    prismaMock.runTranscript.findUnique.mockResolvedValue(null as never);
    expect(await getTranscript('r1')).toBeNull();
  });

  it('reads back the messages + counters', async () => {
    prismaMock.runTranscript.findUnique.mockResolvedValue({
      runId: 'r1', messages, turns: 2, revisions: 1,
      inputTokens: 100, outputTokens: 40, totalTokens: 140, updatedAt: new Date('2026-07-03T12:00:00Z'),
    } as never);

    const stored = await getTranscript('r1');
    expect(stored?.messages).toEqual(messages);
    expect(stored?.turns).toBe(2);
    expect(stored?.totalTokens).toBe(140);
  });

  it('tolerates a null messages column (empty transcript)', async () => {
    prismaMock.runTranscript.findUnique.mockResolvedValue({
      runId: 'r1', messages: null, turns: 0, revisions: 0,
      inputTokens: 0, outputTokens: 0, totalTokens: 0, updatedAt: new Date(),
    } as never);
    expect((await getTranscript('r1'))?.messages).toEqual([]);
  });
});

describe('pendingParkCalls', () => {
  it('returns the last assistant turn\'s tool calls when parked', () => {
    const calls = [{ id: 'g1', name: 'open_pr', arguments: '{}' }];
    const parked = pendingParkCalls([
      { role: 'user', content: 'ship it' },
      { role: 'assistant', content: 'Opening the PR.', toolCalls: calls } as never,
    ]);
    expect(parked).toEqual(calls);
  });

  it('returns null when the last turn already has its tool results (not parked)', () => {
    expect(pendingParkCalls([
      { role: 'assistant', content: '', toolCalls: [{ id: 'g1', name: 'open_pr', arguments: '{}' }] } as never,
      { role: 'tool', content: 'PR #1', toolCallId: 'g1', name: 'open_pr' },
    ])).toBeNull();
  });

  it('returns null for an empty transcript or a plain assistant answer', () => {
    expect(pendingParkCalls([])).toBeNull();
    expect(pendingParkCalls([{ role: 'assistant', content: 'done' }])).toBeNull();
  });
});

describe('appendClarificationAnswer', () => {
  const stored = (messages: ChatMessage[]) => ({
    runId: 'r1', messages, turns: 2, revisions: 0,
    inputTokens: 10, outputTokens: 5, totalTokens: 15, updatedAt: new Date(),
  });

  it('appends the answer as the ask_human tool result (+ deferrals for siblings)', async () => {
    prismaMock.runTranscript.findUnique.mockResolvedValue(stored([
      { role: 'user', content: 'Build it' },
      { role: 'assistant', content: '', toolCalls: [
        { id: 'a1', name: 'ask_human', arguments: '{"question":"Which DB?"}' },
        { id: 's1', name: 'read_file', arguments: '{"path":"x"}' },
      ] } as never,
    ]) as never);
    prismaMock.runTranscript.upsert.mockResolvedValue({} as never);

    expect(await appendClarificationAnswer('r1', 'Use Postgres')).toBe(true);

    const saved = (prismaMock.runTranscript.upsert.mock.calls[0][0] as any).update.messages as ChatMessage[];
    // original 2 messages + one tool result per call
    expect(saved).toHaveLength(4);
    expect(saved[2]).toMatchObject({ role: 'tool', toolCallId: 'a1', name: 'ask_human', content: 'Use Postgres' });
    expect(saved[3]).toMatchObject({ role: 'tool', toolCallId: 's1', name: 'read_file' });
    expect((saved[3] as any).content).toMatch(/Deferred/);
  });

  it('is a no-op (false) when the transcript is not an ask_human park', async () => {
    prismaMock.runTranscript.findUnique.mockResolvedValue(stored([
      { role: 'assistant', content: 'Done; please review.' }, // no tool calls
    ]) as never);
    expect(await appendClarificationAnswer('r1', 'x')).toBe(false);
    expect(prismaMock.runTranscript.upsert).not.toHaveBeenCalled();
  });

  it('is a no-op (false) when there is no stored transcript', async () => {
    prismaMock.runTranscript.findUnique.mockResolvedValue(null as never);
    expect(await appendClarificationAnswer('r1', 'x')).toBe(false);
  });
});
