import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect, vi } from 'vitest';
import {
  buildDockerRunArgs,
  containerConfigFromEnv,
  defaultSandboxUser,
  ContainerSandbox,
  assertContainerRuntime,
  gitMountsForWorkspace,
  type ContainerConfig,
} from './containerSandbox';
import type { Sandbox, ExecResult } from './sandbox';

const CFG: ContainerConfig = {
  image: 'lumey/runner:1',
  network: 'none',
  memory: '2g',
  cpus: '2',
  pidsLimit: 512,
  user: '1000:1000',
  readOnly: true,
};

/** A fake base sandbox that records exec calls and returns a canned result. */
function fakeBase(overrides: Partial<Sandbox> = {}): Sandbox & { calls: Array<{ cmd: string; args: string[]; opts: unknown }> } {
  const calls: Array<{ cmd: string; args: string[]; opts: unknown }> = [];
  const ok: ExecResult = { stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false };
  return {
    calls,
    root: '/host/work',
    resolve: (p: string) => `/host/work/${p}`,
    readFile: vi.fn(async () => 'file'),
    writeFile: vi.fn(async () => undefined),
    list: vi.fn(async () => ['a']),
    dispose: vi.fn(async () => undefined),
    exec: vi.fn(async (cmd: string, args: string[], opts: unknown) => {
      calls.push({ cmd, args, opts });
      return ok;
    }),
    ...overrides,
  } as never;
}

describe('buildDockerRunArgs', () => {
  it('produces a hardened, no-network, resource-capped run with the workspace mounted', () => {
    const argv = buildDockerRunArgs(CFG, '/host/work', 'bash', ['-c', 'echo hi']);
    const joined = argv.join(' ');
    expect(argv[0]).toBe('run');
    expect(joined).toContain('--rm');
    expect(joined).toContain('--network none');
    expect(joined).toContain('--memory 2g');
    expect(joined).toContain('--cpus 2');
    expect(joined).toContain('--pids-limit 512');
    expect(joined).toContain('--cap-drop ALL');
    expect(joined).toContain('--security-opt no-new-privileges');
    expect(joined).toContain('--read-only');
    expect(joined).toContain('--user 1000:1000');
    expect(joined).toContain('-v /host/work:/workspace');
    expect(joined).toContain('-w /workspace');
    // the actual command lands AFTER the image, unshelled
    expect(argv.slice(argv.indexOf('lumey/runner:1'))).toEqual(['lumey/runner:1', 'bash', '-c', 'echo hi']);
  });

  it('maps a relative cwd into the container workdir', () => {
    const argv = buildDockerRunArgs(CFG, '/host/work', 'ls', [], { cwd: 'packages/app' });
    expect(argv.join(' ')).toContain('-w /workspace/packages/app');
  });

  it('forwards env by NAME only (never value) so secrets do not hit the argv', () => {
    const argv = buildDockerRunArgs(CFG, '/host/work', 'node', ['x.js'], { env: { API_KEY: 'super-secret', FOO: 'bar' } });
    expect(argv).toContain('-e');
    expect(argv).toContain('API_KEY');
    expect(argv).toContain('FOO');
    // the secret VALUE must never appear anywhere on the argv
    expect(argv.join(' ')).not.toContain('super-secret');
  });

  it('omits read-only flags when a writable root is configured', () => {
    const argv = buildDockerRunArgs({ ...CFG, readOnly: false }, '/host/work', 'sh', []);
    expect(argv.join(' ')).not.toContain('--read-only');
  });
});

describe('buildDockerRunArgs — git same-path mounts', () => {
  // A worktree's `.git` is a FILE holding `gitdir: <abs host path>`. Without
  // that path present at the SAME location inside the container, every git
  // call dies with `not a git repository` and the run can never commit.
  it('mounts an extra host path at its own absolute path, read-write', () => {
    const argv = buildDockerRunArgs(CFG, '/host/work', 'git', ['status'], {}, [{ hostPath: '/repo/.git' }]);
    expect(argv.join(' ')).toContain('-v /repo/.git:/repo/.git');
    expect(argv.join(' ')).not.toContain('/repo/.git:/repo/.git:ro');
  });

  it('honours readOnly when asked', () => {
    const argv = buildDockerRunArgs(CFG, '/host/work', 'git', [], {}, [{ hostPath: '/ro/path', readOnly: true }]);
    expect(argv.join(' ')).toContain('-v /ro/path:/ro/path:ro');
  });

  it('never double-mounts the workspace root or a repeated path', () => {
    const argv = buildDockerRunArgs(CFG, '/host/work', 'git', [], {}, [
      { hostPath: '/host/work' },
      { hostPath: '/repo/.git' },
      { hostPath: '/repo/.git' },
    ]);
    const mounts = argv.filter((a, i) => argv[i - 1] === '-v');
    expect(mounts).toEqual(['/host/work:/workspace', '/repo/.git:/repo/.git']);
  });

  it('emits no extra mounts when none are supplied (unchanged behaviour)', () => {
    const argv = buildDockerRunArgs(CFG, '/host/work', 'bash', []);
    const mounts = argv.filter((a, i) => argv[i - 1] === '-v');
    expect(mounts).toEqual(['/host/work:/workspace']);
  });

  it('keeps the command after the image even with extra mounts', () => {
    const argv = buildDockerRunArgs(CFG, '/host/work', 'git', ['commit'], {}, [{ hostPath: '/repo/.git' }]);
    expect(argv.slice(argv.indexOf(CFG.image))).toEqual([CFG.image, 'git', 'commit']);
  });
});

describe('gitMountsForWorkspace', () => {
  it('returns the repository git-common-dir for a git workspace', async () => {
    const base = fakeBase({
      exec: vi.fn(async () => ({ stdout: '/repo/.git\n', stderr: '', exitCode: 0, timedOut: false, truncated: false })),
    });
    await expect(gitMountsForWorkspace(base)).resolves.toEqual([{ hostPath: '/repo/.git' }]);
  });

  it('layers config and hooks back read-only over the writable git dir', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumey-mounts-'));
    await fs.writeFile(path.join(dir, 'config'), '');
    const base = fakeBase({
      exec: vi.fn(async () => ({ stdout: `${dir}\n`, stderr: '', exitCode: 0, timedOut: false, truncated: false })),
    });
    await expect(gitMountsForWorkspace(base)).resolves.toEqual([
      { hostPath: dir },
      { hostPath: path.join(dir, 'config'), readOnly: true },
      { hostPath: path.join(dir, 'hooks'), readOnly: true }, // created when absent
    ]);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('returns nothing for a non-git workspace (plain temp dir)', async () => {
    const base = fakeBase({
      exec: vi.fn(async () => ({ stdout: '', stderr: 'not a git repository', exitCode: 128, timedOut: false, truncated: false })),
    });
    await expect(gitMountsForWorkspace(base)).resolves.toEqual([]);
  });

  it('never throws when git is unavailable — the run surfaces the real error later', async () => {
    const base = fakeBase({ exec: vi.fn(async () => { throw new Error('spawn git ENOENT'); }) });
    await expect(gitMountsForWorkspace(base)).resolves.toEqual([]);
  });
});

describe('containerConfigFromEnv', () => {
  it('is null (worktree mode) by default', () => {
    expect(containerConfigFromEnv({})).toBeNull();
    expect(containerConfigFromEnv({ LUMEY_SANDBOX_MODE: 'worktree' })).toBeNull();
  });

  it('throws fail-closed when container mode is on but no image is set', () => {
    expect(() => containerConfigFromEnv({ LUMEY_SANDBOX_MODE: 'container' })).toThrow(/LUMEY_SANDBOX_IMAGE/);
  });

  it('reads a full config with sane defaults', () => {
    const cfg = containerConfigFromEnv({ LUMEY_SANDBOX_MODE: 'container', LUMEY_SANDBOX_IMAGE: 'img:1' });
    expect(cfg).toMatchObject({ image: 'img:1', network: 'none', memory: '2g', cpus: '2', pidsLimit: 512, user: defaultSandboxUser(), readOnly: true });
  });

  it('runs as the owner of the workspace on Linux, and never as root', () => {
    expect(defaultSandboxUser('linux', 1001, 118)).toBe('1001:118');
    expect(defaultSandboxUser('linux', 0, 0)).toBe('1000:1000');
    expect(defaultSandboxUser('linux', 1001, 0)).toBe('1000:1000');
    expect(defaultSandboxUser('darwin', 501, 20)).toBe('1000:1000');
    expect(defaultSandboxUser('win32')).toBe('1000:1000');
    expect(containerConfigFromEnv({ LUMEY_SANDBOX_MODE: 'container', LUMEY_SANDBOX_IMAGE: 'i', LUMEY_SANDBOX_USER: '7:8' })?.user).toBe('7:8');
  });

  it('honours explicit overrides', () => {
    const cfg = containerConfigFromEnv({
      LUMEY_SANDBOX_MODE: 'container', LUMEY_SANDBOX_IMAGE: 'img:2',
      LUMEY_SANDBOX_NETWORK: 'bridge', LUMEY_SANDBOX_MEMORY: '4g', LUMEY_SANDBOX_PIDS: '1024',
      LUMEY_SANDBOX_WRITABLE_ROOT: 'true',
    });
    expect(cfg).toMatchObject({ network: 'bridge', memory: '4g', pidsLimit: 1024, readOnly: false });
  });
});

describe('ContainerSandbox stops the container, not just the docker client', () => {
  const ran = (timedOut: boolean): ExecResult => ({ stdout: '', stderr: '', exitCode: null, timedOut, truncated: false });
  const nameOf = (args: string[]) => args[args.indexOf('--name') + 1];

  it('kills the named container after a timeout', async () => {
    const exec = vi.fn(async (_c: string, args: string[]) => ran(args[0] === 'run'));
    await new ContainerSandbox(fakeBase({ exec }), CFG).exec('sleep', ['99']);
    expect(exec.mock.calls[1]?.[1]).toEqual(['kill', nameOf(exec.mock.calls[0][1])]);
  });

  it('kills it when the run is aborted', async () => {
    const exec = vi.fn(async (_c: string, _a: string[]) => ran(false));
    await new ContainerSandbox(fakeBase({ exec }), CFG).exec('sleep', ['99'], { signal: AbortSignal.abort() });
    expect(exec.mock.calls[1]?.[1][0]).toBe('kill');
  });
});

describe('ContainerSandbox', () => {
  it('delegates file ops to the base worktree', async () => {
    const base = fakeBase();
    const sb = new ContainerSandbox(base, CFG);
    expect(sb.root).toBe('/host/work');
    await sb.readFile('a.ts');
    await sb.writeFile('b.ts', 'x');
    await sb.list('.');
    await sb.dispose();
    expect(base.readFile).toHaveBeenCalledWith('a.ts');
    expect(base.writeFile).toHaveBeenCalledWith('b.ts', 'x');
    expect(base.dispose).toHaveBeenCalled();
  });

  it('runs exec inside docker via the base sandbox (so timeouts/kill still apply)', async () => {
    const base = fakeBase();
    const sb = new ContainerSandbox(base, CFG);
    await sb.exec('run_tests', ['--all'], { timeoutMs: 5000, env: { TOKEN: 't' } });
    expect(base.calls).toHaveLength(1);
    expect(base.calls[0].cmd).toBe('docker');
    expect(base.calls[0].args[0]).toBe('run');
    expect(base.calls[0].args).toContain('run_tests');
    // env forwarded by name; the docker client env carries the value
    expect(base.calls[0].args).toContain('TOKEN');
    expect((base.calls[0].opts as { env?: Record<string, string> }).env).toEqual({ TOKEN: 't' });
  });
});

describe('assertContainerRuntime (fail-closed)', () => {
  it('resolves when docker version succeeds', async () => {
    const base = fakeBase();
    await expect(assertContainerRuntime(base)).resolves.toBeUndefined();
  });

  it('throws when docker cannot be launched', async () => {
    const base = fakeBase({ exec: vi.fn(async () => { throw new Error('ENOENT docker'); }) as never });
    await expect(assertContainerRuntime(base)).rejects.toThrow(/could not be launched/);
  });

  it('throws when docker exits non-zero (no daemon)', async () => {
    const base = fakeBase({
      exec: vi.fn(async () => ({ stdout: '', stderr: 'Cannot connect to the Docker daemon', exitCode: 1, timedOut: false, truncated: false })) as never,
    });
    await expect(assertContainerRuntime(base)).rejects.toThrow(/not usable/);
  });
});
