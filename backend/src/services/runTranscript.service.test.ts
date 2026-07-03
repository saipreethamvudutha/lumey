import './../test/prismaMock';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { prismaMock } from '../test/prismaMock';
import { saveTranscript, getTranscript } from './runTranscript.service';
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
