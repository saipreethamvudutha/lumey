/**
 * A model server for tests: a real HTTP endpoint that speaks the OpenAI dialect and answers
 * from a script. Everything above it (client, routing, loop, tools, git) is the real code.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Asked {
  readonly system: string;
  /** The first user message: the task. */
  readonly task: string;
  readonly messages: { role: string; content: string | null; tool_calls?: unknown[] }[];
  /** Tool results since the task began. */
  readonly toolResults: string[];
  readonly tools: string[];
  readonly structured: boolean;
}
export type Said = string | { call: string; args: Record<string, unknown> } | { status: number } | 'HANG';

export async function startScriptedModel(answer: (q: Asked) => Said) {
  const asked: Asked[] = [];
  let n = 0;
  const server = http.createServer((req, res) => {
    if (!req.url?.endsWith('/chat/completions')) return void res.writeHead(404).end();
    let raw = '';
    req.on('data', (c: Buffer) => { raw += c.toString(); });
    req.on('end', () => {
      const body = JSON.parse(raw) as { messages: Asked['messages']; tools?: { function: { name: string } }[]; stream?: boolean; response_format?: unknown };
      const q: Asked = {
        system: body.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n'),
        task: body.messages.find((m) => m.role === 'user')?.content ?? '',
        messages: body.messages,
        toolResults: body.messages.filter((m) => m.role === 'tool').map((m) => m.content ?? ''),
        tools: (body.tools ?? []).map((t) => t.function.name),
        structured: body.response_format !== undefined,
      };
      asked.push(q);
      const said = answer(q);
      if (said === 'HANG') return;
      if (typeof said === 'object' && 'status' in said) return void res.writeHead(said.status, { 'content-type': 'application/json' }).end('{"error":{"message":"scripted failure"}}');
      const content = typeof said === 'string' ? said : null;
      const calls = typeof said === 'string' ? undefined : [{ index: 0, id: `call_${++n}`, type: 'function', function: { name: said.call, arguments: JSON.stringify(said.args) } }];
      const finish = calls ? 'tool_calls' : 'stop';
      const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content, tool_calls: calls }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage })}\n\n`);
        return void res.end('data: [DONE]\n\n');
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content, tool_calls: calls }, finish_reason: finish }], usage }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    asked,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}
