/** Slack for tests: its web calls, and the connection button presses come through. Nothing leaves this machine. */
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';

export interface SlackCall {
  method: string;
  token: string;
  body: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- whatever was sent
}

export async function startFakeSlack(people: Record<string, string>) {
  const calls: SlackCall[] = [];
  const lines = new Set<Duplex>();
  const heard: string[] = [];
  const out = { url: '', calls, heard, lines, fail: null as string | null, press: (_payload: object) => undefined as void, close: async () => undefined as void };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => { raw += c.toString(); });
    req.on('end', () => {
      const method = req.url!.split('/').pop()!;
      const body = raw.startsWith('{') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
      calls.push({ method, token: String(req.headers.authorization).replace('Bearer ', ''), body });
      const say = (v: object) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(v));
      if (out.fail && method === 'chat.postMessage') return say({ ok: false, error: out.fail });
      if (method === 'users.lookupByEmail') return say(people[body.email] ? { ok: true, user: { id: people[body.email] } } : { ok: false, error: 'users_not_found' });
      if (method === 'apps.connections.open') return say({ ok: true, url: `${out.url.replace('http', 'ws')}/socket` });
      return say({ ok: true, channel: 'D1', ts: '1.2' });
    });
  });
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    lines.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => lines.delete(socket));
    socket.on('data', (d: Buffer) => { // short masked text frames only
      if ((d[0] & 0x0f) === 8) return void socket.destroy();
      const len = d[1] & 0x7f;
      if ((d[0] & 0x0f) === 1) heard.push(Buffer.from(d.subarray(6, 6 + len).map((b, i) => b ^ d[2 + (i % 4)])).toString());
    });
  });
  const send = (v: object) => {
    const data = Buffer.from(JSON.stringify(v));
    const head = data.length < 126 ? Buffer.from([0x81, data.length]) : Buffer.from([0x81, 126, data.length >> 8, data.length & 0xff]);
    for (const s of lines) s.write(Buffer.concat([head, data]));
  };
  let n = 0;
  out.press = (payload) => send({ type: 'interactive', envelope_id: `e${++n}`, payload: { type: 'block_actions', container: { channel_id: 'D1', message_ts: '1.2' }, ...payload } });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  out.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  out.close = () => new Promise((r) => { for (const s of lines) s.destroy(); server.closeAllConnections(); server.close(() => r()); });
  return out;
}
