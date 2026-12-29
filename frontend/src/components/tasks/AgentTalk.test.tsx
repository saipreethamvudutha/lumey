import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import api from '@/api/client';
import { ModelRuleNote } from '@/components/oversight/parts';
import { awaitingAgent, type TaskComment } from '@/lib/agentTalk';
import { Delivery, MissionChat } from './AgentTalk';

vi.mock('@/api/client', () => ({ default: { get: vi.fn(), post: vi.fn() } }));
const get = vi.mocked(api.get);
const post = vi.mocked(api.post);
const show = (el: React.ReactElement) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{el}</QueryClientProvider>);
const at = new Date().toISOString();
const comment = (m: Partial<NonNullable<TaskComment['agentMessages']>[number]> = {}, id = 'c1'): TaskComment => ({
  id, authorId: 'kim', content: '<p>use blue</p>', kind: 'to_agent', createdAt: at, updatedAt: at, author: { id: 'kim', name: 'Kim', role: 'ENGINEER' },
  agentMessages: [{ id: 'm', agentId: 'byte', readAt: null, problem: null, agent: { name: 'Byte' }, ...m }],
});
beforeEach(() => { get.mockReset(); post.mockReset(); });

describe('whether a message arrived', () => {
  it('says waiting, read, or why not', () => {
    show(<Delivery comment={comment()} />);
    expect(screen.getByRole('listitem')).toHaveTextContent('Byte reads this before its next step');
    show(<Delivery comment={comment({ readAt: at })} />);
    expect(screen.getAllByRole('listitem')[1]).toHaveTextContent(/Byte read this/);
    show(<Delivery comment={comment({ problem: 'Byte is switched off.' })} />);
    expect(screen.getAllByRole('listitem')[2]).toHaveTextContent('Byte did not read this. Byte is switched off.');
  });
  it('asks again only while an answer is due', () => {
    const answer: TaskComment = { id: 'c2', authorId: 'byte', content: 'ok', createdAt: at, updatedAt: at };
    expect(awaitingAgent([comment()])).toBe(true);
    expect(awaitingAgent([comment({ readAt: at }), answer])).toBe(false);
    expect(awaitingAgent([comment({ problem: 'no' })])).toBe(false);
    expect(awaitingAgent([comment()], Date.now() + 3_600_000)).toBe(false);
    expect(awaitingAgent([answer])).toBe(false);
  });
});

describe('the conversation on a mission', () => {
  const crew = [{ agentId: 'bloop', name: 'Bloop', canWrite: false }, { agentId: 'byte', name: 'Byte', canWrite: true }, { agentId: 'dotty', name: 'Dotty', canWrite: true }];
  const mission = (status: string) => ({ taskId: 't', status, crew, steps: [{ status: 'RUNNING', kind: 'WORK', agentId: 'dotty' }] }) as never;

  it('writes to who is working, as plain text, and can choose someone else', async () => {
    get.mockResolvedValue({ data: { data: [] } });
    post.mockResolvedValue({ data: { data: {} } });
    show(<MissionChat mission={mission('RUNNING')} canWrite />);
    const who = screen.getByRole('combobox', { name: 'Who should read it' });
    expect(who).toHaveValue('dotty');
    expect(screen.queryByRole('option', { name: 'To Bloop' })).toBeNull();
    fireEvent.change(who, { target: { value: 'byte' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Your message' }), { target: { value: '<b>hi</b>' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/tasks/t/comments', { content: '<p>&lt;b&gt;hi&lt;/b&gt;</p>', toAgentIds: ['byte'] }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Your message' })).toHaveValue(''));
  });

  it('keeps what you wrote when sending fails', async () => {
    get.mockResolvedValue({ data: { data: [] } });
    post.mockRejectedValue(new Error('offline'));
    show(<MissionChat mission={mission('RUNNING')} canWrite />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Your message' }), { target: { value: 'hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Your message' })).toHaveValue('hello');
  });

  it('offers no box when nobody would read it or you may not write', () => {
    get.mockResolvedValue({ data: { data: [] } });
    show(<MissionChat mission={mission('AWAITING_REVIEW')} canWrite />);
    show(<MissionChat mission={mission('RUNNING')} canWrite={false} />);
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});

describe('a gateway rule that beats the choice', () => {
  const rule = { name: 'Cheap first', tier: 'LOCAL', model: 'small', onlyFor: null };
  it('is named with the model it uses, and not when it picks the same one', async () => {
    get.mockResolvedValue({ data: { data: [rule, { ...rule, name: 'Urgent', onlyFor: 'P0 cards' }, { ...rule, name: 'Same', model: 'big' }] } });
    show(<ModelRuleNote value={{ tier: 'LOCAL', name: 'big' }} projectId="p" />);
    const note = await screen.findByRole('status');
    expect(note).toHaveTextContent('“Cheap first” sends this work to small, not big');
    expect(note).toHaveTextContent('“Urgent” sends P0 cards to small');
    expect(note).not.toHaveTextContent('Same');
  });
  it('asks nothing while no model is chosen', () => {
    show(<ModelRuleNote value={null} projectId="p" />);
    expect(get).not.toHaveBeenCalled();
  });
});
