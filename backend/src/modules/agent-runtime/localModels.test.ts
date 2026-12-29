import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CATALOG, cancelPull, detectHardware, fitOf, localModels, parseNvidiaSmi, startPull } from './localModels';

const laptop = { memoryGb: 16.9, gpu: { name: 'x', memoryGb: 6.4, freeGb: null }, unified: false };

describe('what fits', () => {
  it('knows fast from slow from impossible', () => {
    expect(fitOf(4.2, laptop)).toBe('fast');
    expect(fitOf(9.3, laptop)).toBe('slow');
    expect(fitOf(18.6, laptop)).toBe('too-big');
    expect(fitOf(4.2, { memoryGb: 16, gpu: null, unified: false })).toBe('slow');
    expect(fitOf(18.6, { memoryGb: 38, gpu: null, unified: true })).toBe('fast');
  });
  it('reads nvidia-smi, takes the larger card, and copes with nonsense', () => {
    expect(parseNvidiaSmi('A, 6141, 5920\nB, 24564, 100\n')).toMatchObject({ name: 'B' });
    expect(parseNvidiaSmi('No devices were found')).toBeNull();
    expect(parseNvidiaSmi('')).toBeNull();
  });
  it('reports this machine', async () => {
    const hw = await detectHardware();
    expect(hw.memoryGb).toBeGreaterThan(0);
    expect(hw.cores).toBeGreaterThan(0);
  });
});

describe('the model server', () => {
  let server: http.Server;
  let env: NodeJS.ProcessEnv;
  let mode: 'ok' | 'error' | 'hang' = 'ok';
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const send = (d: unknown) => res.end(JSON.stringify(d));
      if (req.url === '/api/version') return send({ version: '9' });
      if (req.url === '/api/tags') return send({ models: [{ name: 'ibm/granite4:tiny-h', size: 4.2e9 }, { name: 'eyes:2b', size: 2e9 }, { name: 'big:cloud', size: 300, remote_host: 'https://ollama.com' }] });
      if (req.url === '/api/ps') return send({ models: [{ name: 'ibm/granite4:tiny-h', size: 100, size_vram: 80 }] });
      if (req.url === '/api/show') return void req.on('data', (b: Buffer) => send({ capabilities: b.includes('granite') ? ['completion', 'tools'] : ['completion', 'vision'] }));
      if (req.url === '/api/pull') {
        res.write('{"status":"pulling manifest"}\n{"status":"pulling a","digest":"a","total":100,"completed":40}\n');
        if (mode === 'hang') return;
        return void res.end(mode === 'ok' ? '{"status":"success"}\n' : '{"error":"file does not exist"}\n');
      }
      res.writeHead(404).end();
    }).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    env = { LUMEY_LOCAL_MODEL_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
  });
  afterAll(() => { server.closeAllConnections(); server.close(); });

  it('lists what is installed and really local, and picks one that can use tools', async () => {
    const m = await localModels(env);
    expect(m.installed.map((x) => [x.name, x.supportsTools, x.loaded?.gpuPercent ?? null])).toEqual([['ibm/granite4:tiny-h', true, 80], ['eyes:2b', false, null]]);
    expect(m.ready).toBe('ibm/granite4:tiny-h');
    expect(m.catalog.find((c) => c.name === 'granite4:tiny-h')?.installed).toBe(true);
    expect(m.catalog).toHaveLength(CATALOG.length);
  });
  it('says when nothing is running', async () => {
    expect(await localModels({ LUMEY_LOCAL_MODEL_URL: 'http://127.0.0.1:9' })).toMatchObject({ ollama: { version: null }, installed: [], ready: null });
  });
  const state = async (name: string) => (await localModels(env)).pulls.find((p) => p.name === name);
  it('follows a download to the end', async () => {
    await startPull('a:1b', env);
    await expect.poll(() => state('a:1b')).toMatchObject({ state: 'done', percent: 100 });
  });
  it('reports a failed one, cancels one, and runs one at a time', async () => {
    mode = 'error';
    await startPull('b:1b', env);
    await expect.poll(() => state('b:1b')).toMatchObject({ state: 'failed', status: 'file does not exist' });
    mode = 'hang';
    await startPull('c:1b', env);
    await expect.poll(() => state('c:1b')).toMatchObject({ state: 'running', percent: 40 });
    await expect(startPull('d:1b', env)).rejects.toThrow('still downloading');
    cancelPull('c:1b');
    await expect.poll(() => state('c:1b')).toMatchObject({ state: 'cancelled' });
  });
  it('refuses names that are not names, and cloud models', async () => {
    for (const bad of ['', '../x', 'a b', '--x', 'gpt-oss:120b-cloud', 'x:cloud']) await expect(startPull(bad, env), bad).rejects.toThrow();
  });
});
