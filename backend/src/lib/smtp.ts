/**
 * Sends one email over SMTP. Small on purpose: one message, one recipient, no attachments.
 *
 * A password is only ever sent over an encrypted connection, except to this same machine.
 */
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

export interface SmtpServer {
  host: string;
  port: number;
  /** tls: encrypted from the start (465). starttls: switches to encrypted first (587). none: a relay inside your network. */
  security: 'tls' | 'starttls' | 'none';
  user?: string | null;
  password?: string | null;
  from: string;
  /** Certificates to trust besides the usual ones. Tests use it. */
  ca?: string;
}

export interface Mail {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

const TIMEOUT_MS = 20_000;
const MAX_REPLY = 64_000;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);

export class SmtpError extends Error {
  /** The server said no for good: trying again will not help. */
  constructor(message: string, readonly permanent: boolean) {
    super(message);
  }
}

/** One plain address. Anything that could end a line or add a second recipient is refused. */
export const isAddress = (v: string): boolean => v.length <= 254 && /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+$/.test(v);

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const wrapped = (s: string) => b64(s).replace(/.{76}/g, '$&\r\n');

/** RFC 2047: pieces short enough for one header line, never cutting a character in half. */
function header(value: string): string {
  const clean = value.replace(/[\r\n\0]+/g, ' ').trim();
  if (/^[\x20-\x7e]*$/.test(clean) && clean.length < 900) return clean;
  const parts: string[] = [''];
  for (const ch of clean) {
    if (Buffer.byteLength(parts[parts.length - 1] + ch) > 42) parts.push('');
    parts[parts.length - 1] += ch;
  }
  return parts.map((p) => `=?UTF-8?B?${b64(p)}?=`).join('\r\n ');
}

export function buildMessage(from: string, mail: Mail, now = new Date()): string {
  const boundary = `lumey-${randomUUID()}`;
  const part = (type: string, body: string) => `--${boundary}\r\nContent-Type: ${type}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrapped(body)}\r\n`;
  return [
    `From: Lumey <${from}>`, `To: <${mail.to}>`, `Subject: ${header(mail.subject)}`, `Date: ${now.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${randomUUID()}@${from.split('@')[1]}>`, 'MIME-Version: 1.0', 'Auto-Submitted: auto-generated', `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ].join('\r\n') + `\r\n\r\n${part('text/plain', mail.text)}${mail.html ? part('text/html', mail.html) : ''}--${boundary}--\r\n`;
}

/** Reads replies, which may have several lines, one at a time. */
class Wire {
  private buffer = '';
  private waiting: { ok: (r: { code: number; text: string }) => void; fail: (e: Error) => void } | null = null;
  private broken: Error | null = null;

  constructor(private socket: net.Socket) {
    this.listen();
  }

  private listen(): void {
    this.socket.setEncoding('utf8');
    this.socket.setTimeout(TIMEOUT_MS, () => this.socket.destroy(new Error('the mail server did not answer in time')));
    this.socket.on('data', (d: string) => {
      this.buffer += d;
      if (this.buffer.length > MAX_REPLY) this.socket.destroy(new Error('the mail server sent too much'));
      this.settle();
    });
    this.socket.on('error', (e) => this.stop(e));
    this.socket.on('close', () => this.stop(new Error('the mail server closed the connection')));
  }

  private stop(e: Error): void {
    this.broken ??= e;
    this.waiting?.fail(this.broken);
    this.waiting = null;
  }

  private settle(): void {
    const end = /^\d{3}(?!-)[^\n]*\n/m.exec(this.buffer);
    if (!this.waiting || !end) return;
    const text = this.buffer.slice(0, end.index + end[0].length);
    this.buffer = this.buffer.slice(text.length);
    const { ok } = this.waiting;
    this.waiting = null;
    ok({ code: Number(end[0].slice(0, 3)), text: text.trim() });
  }

  async expect(...codes: number[]): Promise<string> {
    const r = await new Promise<{ code: number; text: string }>((ok, fail) => {
      if (this.broken) return fail(this.broken);
      this.waiting = { ok, fail };
      this.settle();
    });
    if (!codes.includes(r.code)) throw new SmtpError(`the mail server said: ${r.text.slice(0, 300)}`, r.code >= 500);
    return r.text;
  }

  say(line: string, ...codes: number[]): Promise<string> {
    if (/[\r\n]/.test(line)) throw new Error('a mail command may not contain a line break');
    this.socket.write(`${line}\r\n`);
    return this.expect(...codes);
  }

  write(data: string): void {
    this.socket.write(data);
  }

  async encrypt(options: tls.ConnectionOptions): Promise<void> {
    // Anything that came before encryption could have been put there by someone else.
    if (this.buffer) throw new Error('the mail server sent data before the connection was encrypted');
    this.socket.removeAllListeners();
    this.socket = await secure({ ...options, socket: this.socket });
    this.listen();
  }

  end(): void {
    this.socket.end();
    this.socket.destroySoon?.();
  }
}

function secure(options: tls.ConnectionOptions): Promise<tls.TLSSocket> {
  return new Promise((ok, fail) => {
    const s = tls.connect({ minVersion: 'TLSv1.2', ...options }, () => {
      s.off('error', fail);
      ok(s);
    });
    s.once('error', fail);
    s.setTimeout(TIMEOUT_MS, () => s.destroy(new Error('the mail server did not answer in time')));
  });
}

function plain(host: string, port: number): Promise<net.Socket> {
  return new Promise((ok, fail) => {
    const s = net.connect({ host, port }, () => {
      s.off('error', fail);
      ok(s);
    });
    s.once('error', fail);
    s.setTimeout(TIMEOUT_MS, () => s.destroy(new Error('the mail server did not answer in time')));
  });
}

export async function sendMail(server: SmtpServer, mail: Mail): Promise<void> {
  if (!isAddress(mail.to) || !isAddress(server.from)) throw new SmtpError('that is not an email address', true);
  const { host, port } = server;
  if (server.password && server.security === 'none' && !LOOPBACK.has(host)) throw new SmtpError('a password is never sent without encryption', true);
  const options: tls.ConnectionOptions = { host, port, ...(net.isIP(host) ? {} : { servername: host }), ...(server.ca ? { ca: server.ca } : {}) };
  const wire = new Wire(server.security === 'tls' ? await secure(options) : await plain(host, port));
  try {
    await wire.expect(220);
    let offers = await wire.say('EHLO lumey.local', 250);
    if (server.security === 'starttls') {
      await wire.say('STARTTLS', 220);
      await wire.encrypt(options);
      offers = await wire.say('EHLO lumey.local', 250);
    }
    if (server.user && server.password) {
      if (/^250[ -]AUTH\b.*\bPLAIN\b/im.test(offers)) await wire.say(`AUTH PLAIN ${b64(`\0${server.user}\0${server.password}`)}`, 235);
      else {
        await wire.say('AUTH LOGIN', 334);
        await wire.say(b64(server.user), 334);
        await wire.say(b64(server.password), 235);
      }
    }
    await wire.say(`MAIL FROM:<${server.from}>`, 250);
    await wire.say(`RCPT TO:<${mail.to}>`, 250, 251);
    await wire.say('DATA', 354);
    // The body is base64 and no header starts with a dot, so no line can end the message early.
    wire.write(buildMessage(server.from, mail));
    await wire.say('.', 250);
    await wire.say('QUIT', 221).catch(() => undefined); // it is sent already
  } finally {
    wire.end();
  }
}
