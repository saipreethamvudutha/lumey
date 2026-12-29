/** A mail server for tests. Keeps what it received and sends nothing anywhere. */
import net, { type AddressInfo } from 'node:net';
import tls from 'node:tls';

export interface FakeSmtp {
  port: number;
  /** Every line it was told, with "[tls] " in front once the connection was encrypted. */
  lines: string[];
  mails: { to: string; raw: string; subject: string; text: string }[];
  reject: string | null;
  close(): Promise<void>;
}

const decode = (raw: string): { subject: string; text: string } => {
  const subject = /^Subject: ([\s\S]*?)\r\n(?! )/m.exec(raw)?.[1] ?? '';
  const words = subject.replace(/\?=\r\n =\?UTF-8\?B\?/g, '?==?UTF-8?B?').replace(/=\?UTF-8\?B\?([^?]*)\?=/g, (_, b: string) => Buffer.from(b, 'base64').toString('utf8'));
  const body = /Content-Type: text\/plain[\s\S]*?\r\n\r\n([\s\S]*?)\r\n--/.exec(raw)?.[1] ?? '';
  return { subject: words, text: Buffer.from(body, 'base64').toString('utf8') };
};

export async function startFakeSmtp(opts: { cert?: { key: string; cert: string }; security?: 'tls' | 'starttls' | 'none'; auth?: string; inject?: boolean } = {}): Promise<FakeSmtp> {
  const out: FakeSmtp = { port: 0, lines: [], mails: [], reject: null, close: async () => undefined };
  const sockets = new Set<net.Socket>();
  const talk = (socket: net.Socket, encrypted: boolean, greet: boolean) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.setEncoding('utf8');
    let buffer = '';
    let to = '';
    let data = false;
    const say = (s: string) => socket.write(`${s}\r\n`);
    if (greet) say('220 fake ready');
    socket.on('data', (d: string) => {
      buffer += d;
      for (;;) {
        if (data) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          const raw = buffer.slice(0, end + 2);
          buffer = buffer.slice(end + 5);
          data = false;
          out.mails.push({ to, raw, ...decode(raw) });
          say('250 taken');
          continue;
        }
        const nl = buffer.indexOf('\r\n');
        if (nl < 0) return;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        out.lines.push(`${encrypted ? '[tls] ' : ''}${line}`);
        if (/^EHLO/.test(line)) {
          say('250-fake');
          if (opts.auth) say(`250-AUTH ${opts.auth}`);
          say('250 STARTTLS');
        } else if (line === 'STARTTLS') {
          socket.write(`220 go\r\n${opts.inject ? '250 injected\r\n' : ''}`);
          socket.removeAllListeners('data');
          talk(new tls.TLSSocket(socket, { isServer: true, ...opts.cert }), true, false);
          return;
        } else if (/^AUTH PLAIN/.test(line)) say('235 welcome');
        else if (line === 'AUTH LOGIN') say('334 VXNlcm5hbWU6');
        else if (/^MAIL FROM/.test(line)) say('250 ok');
        else if (/^RCPT TO/.test(line)) { to = /<(.*)>/.exec(line)![1]; say(out.reject ?? '250 ok'); }
        else if (line === 'DATA') { data = true; say('354 go on'); }
        else if (line === 'QUIT') { say('221 bye'); socket.end(); }
        else say(out.lines[out.lines.length - 2]?.endsWith('AUTH LOGIN') ? '334 UGFzc3dvcmQ6' : '235 welcome');
      }
    });
  };
  const server = opts.security === 'tls' ? tls.createServer(opts.cert!, (s) => talk(s, true, true)) : net.createServer((s) => talk(s, false, true));
  server.on('tlsClientError', () => undefined);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  out.port = (server.address() as AddressInfo).port;
  out.close = () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); });
  return out;
}
