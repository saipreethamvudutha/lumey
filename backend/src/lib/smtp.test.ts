import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startFakeSmtp, type FakeSmtp } from '../test/fakeSmtp';
import { buildMessage, isAddress, sendMail, type SmtpServer } from './smtp';

/** A certificate made for this run only. Null where openssl is missing. */
const cert = (() => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lumey-cert-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', 'k.pem', '-out', 'c.pem'], { cwd: dir, stdio: 'ignore', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
    return { key: readFileSync(path.join(dir, 'k.pem'), 'utf8'), cert: readFileSync(path.join(dir, 'c.pem'), 'utf8') };
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

let fake: FakeSmtp;
afterEach(() => fake?.close());
const mail = { to: 'kim@example.com', subject: 'Byte braucht dich: Preise prüfen 🚀 und noch viel mehr Text danach', text: 'Hallo\n.\n..\nEnde', html: '<p>Hallo</p>' };
const at = (over: Partial<SmtpServer> = {}): SmtpServer => ({ host: 'localhost', port: fake.port, security: 'none', from: 'lumey@example.com', ...over });

describe('sendMail', () => {
  it('delivers text, subject and lone dots unchanged', async () => {
    fake = await startFakeSmtp();
    await sendMail(at({ host: '127.0.0.1' }), mail);
    expect(fake.mails).toMatchObject([{ to: 'kim@example.com', subject: mail.subject, text: mail.text }]);
    expect(fake.mails[0].raw.split('\r\n').every((l) => l.length <= 200)).toBe(true);
  });

  it('refuses a password in the open, before it says anything', async () => {
    fake = await startFakeSmtp({ auth: 'PLAIN' });
    await expect(sendMail(at({ host: 'mail.example.com', user: 'u', password: 'p' }), mail)).rejects.toThrow('never sent without encryption');
    expect(fake.lines).toEqual([]);
  });

  it('tells a final no from a passing one', async () => {
    fake = await startFakeSmtp();
    fake.reject = '550 no such user';
    await expect(sendMail(at({ host: '127.0.0.1' }), mail)).rejects.toMatchObject({ permanent: true });
    fake.reject = '451 later';
    await expect(sendMail(at({ host: '127.0.0.1' }), mail)).rejects.toMatchObject({ permanent: false });
    expect(fake.mails).toEqual([]);
  });

  it('cannot be made to add recipients or headers', async () => {
    fake = await startFakeSmtp();
    for (const to of ['a@b.c>\r\nRCPT TO:<d@e.f', 'a@b.c, d@e.f', 'a b@c.d', '<a@b.c>']) await expect(sendMail(at(), { ...mail, to })).rejects.toThrow('not an email address');
    expect(buildMessage('l@example.com', { ...mail, subject: 'x\r\nBcc: d@e.f' })).toContain('Subject: x Bcc: d@e.f\r\nDate');
    expect(isAddress('first.last+tag@sub.example.com')).toBe(true);
  });

  it.skipIf(!cert)('encrypts before it signs in, with STARTTLS and with TLS', async () => {
    for (const security of ['starttls', 'tls'] as const) {
      for (const auth of ['PLAIN LOGIN', 'LOGIN']) {
        fake = await startFakeSmtp({ cert: cert!, security, auth });
        await sendMail(at({ security, user: 'user', password: 'pass', ca: cert!.cert }), mail);
        expect(fake.mails).toHaveLength(1);
        const secret = [Buffer.from('\0user\0pass').toString('base64'), Buffer.from('pass').toString('base64')];
        expect(fake.lines.some((l) => l.startsWith('[tls] ') && secret.some((s) => l.endsWith(s)))).toBe(true);
        expect(fake.lines.some((l) => !l.startsWith('[tls] ') && /AUTH|MAIL/.test(l))).toBe(false);
        await fake.close();
      }
    }
  });

  it.skipIf(!cert)('stops when it cannot trust the server, or when something was slipped in before encryption', async () => {
    fake = await startFakeSmtp({ cert: cert!, security: 'tls' });
    await expect(sendMail(at({ security: 'tls' }), mail)).rejects.toThrow(/self-signed|self signed/);
    await fake.close();
    fake = await startFakeSmtp({ cert: cert!, security: 'starttls', inject: true });
    await expect(sendMail(at({ security: 'starttls', ca: cert!.cert }), mail)).rejects.toThrow('before the connection was encrypted');
    expect(fake.mails).toEqual([]);
  });
});
