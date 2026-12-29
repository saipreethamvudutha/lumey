/** Smart Parse: what is sent to a provider, and what is accepted back from a model. Nothing here reaches the network. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../config/env';
import { createPlanParser } from './planParser';

const settings = env as unknown as Record<string, string | undefined>;
const before = { ...settings };
const fetchMock = vi.fn();
const reply = (body: unknown, status = 200) => fetchMock.mockResolvedValueOnce(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
const claude = (input: unknown, usage?: object) => reply({ content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', name: 'submit_parsed_plan', input }], usage });
const openai = (args: string | undefined, usage?: object) => reply({ choices: [{ message: { tool_calls: [{ function: { arguments: args } }] } }], usage });
const parse = () => createPlanParser().parse('# Plan');

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  Object.assign(settings, { AI_API_KEY: 'test-key', AI_PROVIDER: 'anthropic', INGEST_PARSER_MODEL: '', AI_BASE_URL: undefined });
});
afterEach(() => {
  vi.unstubAllGlobals();
  Object.assign(settings, before);
});

it('sends nothing anywhere without a key', () => {
  settings.AI_API_KEY = undefined;
  expect(() => createPlanParser()).toThrow(/needs AI_API_KEY/);
  expect(fetchMock).not.toHaveBeenCalled();
});

describe('what a model sends back', () => {
  it('is trimmed, given defaults, and stripped of what does not belong', async () => {
    claude({
      projectName: ' Shop ', projectDescription: '  ', warnings: ['careful', 5],
      milestones: [{ title: 'Beta', description: 7, date: '2026-05-01' }],
      epics: [{
        title: 'Pay', backlogTasks: [{ title: 'Later' }],
        sprints: [{ name: 'S1', goal: 'go', startDate: '2026-01-01', endDate: '2026-01-14', tasks: [{
          title: ' Card form ', priority: 'P0', taskType: 'BUG', storyPoints: 3.9, assigneeName: 'Kim', dueDate: '2026-01-05', labels: ['ui', null], milestone: 'Beta',
          acceptanceCriteria: [{ text: 'works', done: true }, { text: 5, done: 'yes' }, null], subtasks: [{ text: 'draw it' }],
        }] }, { name: 'S2', startDate: 'a', endDate: 'b' }],
      }, { title: 'Empty' }],
      rootBacklogTasks: [{ title: 'Odd', priority: 'URGENT', taskType: 'EPIC', storyPoints: 'five', labels: 'x' }],
    });
    const { plan } = await parse();
    expect(plan).toMatchObject({ projectName: 'Shop', projectDescription: null, warnings: ['careful'], milestones: [{ title: 'Beta', description: null, date: '2026-05-01' }] });
    expect(plan.epics[0].sprints[0].tasks[0]).toEqual({
      title: 'Card form', description: null, priority: 'P0', taskType: 'BUG', storyPoints: 3, assigneeName: 'Kim', dueDate: '2026-01-05', labels: ['ui'], milestone: 'Beta',
      acceptanceCriteria: [{ text: 'works', done: true }, { text: '5', done: false }, { text: '', done: false }], subtasks: [{ text: 'draw it', done: false }],
    });
    expect(plan.epics[0].sprints[1]).toMatchObject({ goal: null, tasks: [] });
    expect(plan.epics[1]).toEqual({ title: 'Empty', description: null, sprints: [], backlogTasks: [] });
    expect(plan.rootBacklogTasks[0]).toMatchObject({ priority: 'P2', taskType: 'FEATURE', storyPoints: null, labels: [] });
  });

  it('may be an empty plan', async () => {
    claude({});
    expect((await parse()).plan).toEqual({ projectName: null, projectDescription: null, epics: [], milestones: [], rootBacklogTasks: [], warnings: [] });
  });

  it.each([
    ['nothing', null, /not an object/],
    ['a milestone that is text', { milestones: ['x'] }, /invalid milestone/],
    ['a milestone without a date', { milestones: [{ title: 'x' }] }, /milestone\.date/],
    ['an epic that is text', { epics: ['x'] }, /invalid epic/],
    ['an epic without a title', { epics: [{}] }, /epic\.title/],
    ['a sprint that is text', { epics: [{ title: 'e', sprints: ['x'] }] }, /invalid sprint/],
    ['a sprint without an end', { epics: [{ title: 'e', sprints: [{ name: 's', startDate: 'a' }] }] }, /sprint\.endDate/],
    ['a task that is text', { rootBacklogTasks: ['x'] }, /invalid task/],
    ['a task with a blank title', { rootBacklogTasks: [{ title: ' ' }] }, /task\.title/],
  ])('is refused when it holds %s', async (_what, input, why) => {
    claude(input);
    await expect(parse()).rejects.toThrow(why);
  });
});

describe('Anthropic', () => {
  it('counts tokens and cost for a model whose price is known, and no cost otherwise', async () => {
    const usage = { input_tokens: 1_000_000, output_tokens: 100_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 0 };
    claude({}, usage);
    expect(await parse()).toMatchObject({ provider: 'anthropic', model: 'claude-haiku-4-5', usage: { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadInputTokens: 1_000_000, estimatedCostUsd: 1.6 } });
    settings.INGEST_PARSER_MODEL = 'some-new-model';
    claude({}, usage);
    expect(await parse()).toMatchObject({ model: 'some-new-model', usage: { estimatedCostUsd: 0 } });
    const [url, sent] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(JSON.parse(sent.body).messages).toEqual([{ role: 'user', content: '# Plan' }]);
  });

  it.each([[401, 502, 'AI_AUTH_ERROR'], [429, 429, 'AI_RATE_LIMIT'], [529, 503, 'AI_OVERLOADED'], [503, 503, 'AI_OVERLOADED'], [500, 502, 'AI_PROVIDER_ERROR']])('turns its %i into an error people can act on', async (status, statusCode, code) => {
    reply({ error: { message: 'why' } }, status);
    await expect(parse()).rejects.toMatchObject({ statusCode, code });
  });

  it('copes with an error page and with an answer in words', async () => {
    reply('<html>', 500);
    await expect(parse()).rejects.toThrow('Anthropic 500');
    reply({ content: [{ type: 'text', text: 'Sure!' }] });
    await expect(parse()).rejects.toThrow(/did not call/);
    reply({});
    await expect(parse()).rejects.toThrow(/did not call/);
  });
});

describe('an OpenAI-compatible server', () => {
  beforeEach(() => { settings.AI_PROVIDER = 'openai'; });

  it('is reached at the configured address', async () => {
    Object.assign(settings, { AI_BASE_URL: 'http://localhost:11434/v1/', INGEST_PARSER_MODEL: 'local' });
    openai('{"projectName":"A"}', { prompt_tokens: 7, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 2 } });
    expect(await parse()).toMatchObject({ provider: 'openai', model: 'local', plan: { projectName: 'A' }, usage: { inputTokens: 7, outputTokens: 3, cacheReadInputTokens: 2 } });
    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:11434/v1/chat/completions');
  });

  it('has defaults, also for missing token counts', async () => {
    openai('{}');
    expect(await parse()).toMatchObject({ model: 'gpt-4o-mini', usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0 } });
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.openai.com/v1/chat/completions');
  });

  it('says what went wrong', async () => {
    reply({ error: { message: 'no such model' } }, 404);
    await expect(parse()).rejects.toThrow('OpenAI 404: no such model');
    reply('oops', 500);
    await expect(parse()).rejects.toThrow('OpenAI 500');
    openai(undefined);
    await expect(parse()).rejects.toThrow(/did not call/);
    openai('{broken');
    await expect(parse()).rejects.toThrow(/malformed JSON/);
  });
});
