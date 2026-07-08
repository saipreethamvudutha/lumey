/**
 * ContainerSandbox — opt-in hardened isolation for UNTRUSTED agent execution.
 *
 * `WorktreeSandbox` gives path containment + bounded, minimal-env exec, which is
 * the right boundary for *trusted* local/self-hosted runs. It does **not** stop
 * a command from reaching the network, exhausting host memory, or using kernel
 * capabilities — the command runs as a normal host process. For untrusted code
 * (an agent driven by an external model on a repo you don't fully trust) that
 * isn't enough.
 *
 * This wrapper keeps the workspace on the host (so git + file ops stay simple and
 * the durable WIP-snapshot machinery is unchanged) but runs every agent `exec()`
 * inside a throwaway container via `docker run --rm`, with:
 *
 *   - `--network none` by default — no egress unless the operator opts into a
 *     network/policy explicitly (LUMEY_SANDBOX_NETWORK);
 *   - `--cap-drop ALL` + `--security-opt no-new-privileges` — no ambient kernel
 *     capabilities, no setuid escalation;
 *   - `--memory` / `--cpus` / `--pids-limit` — a fork bomb or OOM can't take the
 *     host down, only the container;
 *   - `--read-only` root fs with a writable `/tmp` tmpfs and the bind-mounted
 *     workspace as the only persistent write target;
 *   - a non-root `--user`.
 *
 * It reuses the base sandbox's own `exec()` to run the `docker` client, so all
 * the tuned process hygiene (timeout, process-group kill, output cap) still
 * applies to the docker invocation. Setup-secret env vars are forwarded by NAME
 * (`-e KEY`, value read from the docker client's env) so they never appear on
 * the container's argv / host `ps`.
 *
 * Opt-in and fail-closed: it is only used when `LUMEY_SANDBOX_MODE=container`,
 * and the adapter refuses to start an untrusted run if the container runtime
 * isn't actually available (see `assertContainerRuntime`) — it never silently
 * downgrades to weaker isolation.
 */
import type { Sandbox, ExecOptions, ExecResult } from './sandbox';

export interface ContainerConfig {
  /** The image agent commands run inside (must carry the repo's toolchain). */
  readonly image: string;
  /** `none` (default, no egress) | `bridge` | a named network. */
  readonly network: string;
  /** Docker `--memory` value, e.g. `2g`. */
  readonly memory: string;
  /** Docker `--cpus` value, e.g. `2`. */
  readonly cpus: string;
  /** Max processes inside the container (fork-bomb guard). */
  readonly pidsLimit: number;
  /** `uid:gid` the command runs as (non-root). */
  readonly user: string;
  /** Read-only root fs + tmpfs `/tmp` (the workspace mount stays writable). */
  readonly readOnly: boolean;
}

const CONTAINER_MOUNT = '/workspace';

/** Resolve the container config from env, or null when container mode is off. */
export function containerConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ContainerConfig | null {
  if ((env.LUMEY_SANDBOX_MODE ?? 'worktree').toLowerCase() !== 'container') return null;
  const image = env.LUMEY_SANDBOX_IMAGE?.trim();
  if (!image) {
    throw new Error(
      'LUMEY_SANDBOX_MODE=container requires LUMEY_SANDBOX_IMAGE (the image agent commands run inside).',
    );
  }
  return {
    image,
    network: env.LUMEY_SANDBOX_NETWORK?.trim() || 'none',
    memory: env.LUMEY_SANDBOX_MEMORY?.trim() || '2g',
    cpus: env.LUMEY_SANDBOX_CPUS?.trim() || '2',
    pidsLimit: Number(env.LUMEY_SANDBOX_PIDS) || 512,
    user: env.LUMEY_SANDBOX_USER?.trim() || '1000:1000',
    readOnly: env.LUMEY_SANDBOX_WRITABLE_ROOT !== 'true',
  };
}

/** Normalise a workspace-relative cwd into a POSIX path under the mount. */
function containerWorkdir(cwd: string | undefined): string {
  if (!cwd) return CONTAINER_MOUNT;
  const clean = cwd.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  return clean ? `${CONTAINER_MOUNT}/${clean}` : CONTAINER_MOUNT;
}

/**
 * Build the `docker run` argv that runs `command args` inside the hardened
 * container with `hostRoot` bind-mounted. Pure — no I/O — so it's exhaustively
 * unit-testable without a container runtime. Env vars are forwarded by NAME
 * (`-e KEY`), never `-e KEY=VALUE`, so secrets don't leak onto the argv.
 */
export function buildDockerRunArgs(
  cfg: ContainerConfig,
  hostRoot: string,
  command: string,
  args: readonly string[],
  opts: ExecOptions = {},
): string[] {
  const envFlags: string[] = [];
  for (const key of Object.keys(opts.env ?? {})) envFlags.push('-e', key);
  return [
    'run',
    '--rm',
    '--network', cfg.network,
    '--memory', cfg.memory,
    '--cpus', cfg.cpus,
    '--pids-limit', String(cfg.pidsLimit),
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    ...(cfg.readOnly ? ['--read-only', '--tmpfs', '/tmp:rw,exec,nosuid'] : []),
    '--user', cfg.user,
    '-v', `${hostRoot}:${CONTAINER_MOUNT}`,
    '-w', containerWorkdir(opts.cwd),
    ...envFlags,
    cfg.image,
    command,
    ...args,
  ];
}

export class ContainerSandbox implements Sandbox {
  constructor(
    private readonly base: Sandbox,
    private readonly cfg: ContainerConfig,
    /** The docker binary (injectable for tests). */
    private readonly dockerBin = 'docker',
  ) {}

  // ── Workspace stays on the host — delegate every file/lifecycle op ──
  get root(): string {
    return this.base.root;
  }
  resolve(relPath: string): string {
    return this.base.resolve(relPath);
  }
  readFile(relPath: string): Promise<string> {
    return this.base.readFile(relPath);
  }
  writeFile(relPath: string, content: string): Promise<void> {
    return this.base.writeFile(relPath, content);
  }
  list(relDir: string): Promise<string[]> {
    return this.base.list(relDir);
  }
  dispose(): Promise<void> {
    return this.base.dispose();
  }
  snapshot(): Promise<void> {
    return this.base.snapshot?.() ?? Promise.resolve();
  }
  clearSnapshot(): Promise<void> {
    return this.base.clearSnapshot?.() ?? Promise.resolve();
  }

  /**
   * Run the agent's command INSIDE the hardened container. We hand the docker
   * invocation to the base sandbox's own `exec` so its timeout / kill-tree /
   * output-cap all still apply — and we forward the setup-secret env by NAME
   * (base.exec puts the values in the docker client's env; `-e KEY` forwards
   * them into the container without exposing them on any argv).
   */
  exec(command: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
    const dockerArgs = buildDockerRunArgs(this.cfg, this.base.root, command, args, opts);
    return this.base.exec(this.dockerBin, dockerArgs, {
      timeoutMs: opts.timeoutMs,
      maxOutputBytes: opts.maxOutputBytes,
      signal: opts.signal,
      // Values live in the docker client's env; the `-e KEY` flags forward them
      // into the container. Never passed to the container on the argv.
      env: opts.env,
    });
  }
}

/**
 * Fail-closed guard: verify the container runtime actually works before an
 * untrusted run starts. Runs `docker version` through the base sandbox's bounded
 * exec; throws a clear error if docker is missing/unreachable, so the adapter
 * never silently downgrades untrusted execution to weaker isolation.
 */
export async function assertContainerRuntime(base: Sandbox, dockerBin = 'docker'): Promise<void> {
  let result: ExecResult;
  try {
    result = await base.exec(dockerBin, ['version', '--format', '{{.Server.Version}}'], { timeoutMs: 10_000 });
  } catch (err) {
    throw new Error(
      `LUMEY_SANDBOX_MODE=container but the container runtime (${dockerBin}) could not be launched: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (result.exitCode !== 0) {
    throw new Error(
      `LUMEY_SANDBOX_MODE=container but ${dockerBin} is not usable (exit ${result.exitCode}): ${result.stderr.trim() || 'no daemon?'}`,
    );
  }
}
