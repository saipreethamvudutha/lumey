# Sandbox isolation & threat model

Every action an agent takes — reading files, running `bash`, running tests,
committing — goes through a **Sandbox**. The Sandbox is where the blast radius of
untrusted model output is contained. Lumey ships two isolation modes behind one
interface; **which one you need is a trust decision**, and this document states
exactly what each protects against so that decision is honest.

> TL;DR: the default `WorktreeSandbox` is the right boundary for **trusted**
> execution (a repo + model your deployment vets). For **untrusted** execution,
> set `LUMEY_SANDBOX_MODE=container` to run every command in a locked-down,
> throwaway container. Container mode is **fail-closed**: if the container
> runtime isn't available, the run refuses to start rather than silently
> downgrading.

---

## What both modes always guarantee

Regardless of mode, the Sandbox contract enforces:

| Guarantee | How |
|---|---|
| **Path containment** | Every file path resolves *inside* the workspace root, symlinks included, or the call throws. A tool cannot read `/etc/passwd` or write outside the workspace. |
| **No implicit shell** | Commands run with an explicit argv (`spawn`, `shell: false`). No shell metacharacter injection through the command layer. |
| **Bounded exec** | Every process has a timeout, an output-size cap, and is killed as a whole process *group* (a backgrounded grandchild can't survive or hang the run). |
| **Minimal env** | Sandbox commands get only `PATH`/`HOME`/locale essentials plus explicitly-injected setup secrets — never the backend's `process.env` (so `printenv` can't read the JWT secret, DB URL, or GitHub token). |
| **Safe host git** | Git that the platform runs outside the sandbox (`hostGit.ts`) ignores repo hooks and fsmonitor, gets none of the backend's env, and uses git directories recorded before the agent ran. Fetches rebuild the clone's config first; pushes run from an empty throwaway repo. The GitHub token goes only to the remote's own host and never enters the sandbox. |
| **`bash` guardrail** | The `bash` tool screens the leading binary against an allowlist and denies known-dangerous patterns (and, under `DRAFT`/`SUGGEST` autonomy, blocks `git commit`/`git push`). |

Autonomy modes and the policy/skill tool gates sit **above** the Sandbox: a
`SUGGEST` run can't call a write tool at all, so it never reaches exec with a
mutating command. The Sandbox is the *last* line, not the only one.

---

## Mode 1 — `WorktreeSandbox` (default): trusted execution

Each run gets its own **git worktree** (or a temp dir) — a cheap, isolated
checkout that shares the object store. Commands run as ordinary **host
processes** with the guarantees above.

**Threats it stops:** path traversal, secret exfiltration via env, runaway/OOM
of a single command (timeout + output cap), zombie background processes.

**Threats it does NOT stop** (by design — this mode assumes trust):
- **Network egress** — a command can reach the internet / your intranet.
- **Host resource exhaustion** beyond a single command's timeout — no global
  memory/CPU/pid cap on what the command spawns within the timeout window.
- **Kernel capabilities** — the process runs with the backend user's ambient
  privileges; there's no capability drop or user-namespace remap.

Use this when **you vet the repo and the model** — internal repos, self-hosted
models, local development. It is the right, low-overhead boundary there.

---

## Mode 2 — `ContainerSandbox`: untrusted execution (opt-in)

Set `LUMEY_SANDBOX_MODE=container` (and `LUMEY_SANDBOX_IMAGE`). The workspace
still lives on the host (so git and the durable WIP-snapshot machinery are
unchanged and simple), but **every agent command runs inside a throwaway
container** via `docker run --rm`, with the workspace bind-mounted read-write and
nothing else persistent.

Each command runs with:

| Hardening | Flag | Stops |
|---|---|---|
| No network | `--network none` (default) | egress / exfiltration / calling home |
| No kernel caps | `--cap-drop ALL` | raw sockets, mount, ptrace, module load, … |
| No privilege escalation | `--security-opt no-new-privileges` | setuid escalation |
| Memory cap | `--memory` (default `2g`) | host OOM |
| CPU cap | `--cpus` (default `2`) | host CPU starvation |
| Process cap | `--pids-limit` (default `512`) | fork bombs |
| Read-only root | `--read-only` + tmpfs `/tmp` | tampering with the image / persistence outside the workspace |
| Non-root | `--user` (never root by default) | running as root inside the container |

Secrets (resolved per-repo setup env) are forwarded by **name** (`-e KEY`, value
read from the docker client's env) so they never appear on the container's argv
or in host `ps`.

#### Why the repository git directory is also mounted

A run works in a **git worktree**, and in a worktree `.git` is not a directory —
it is a file containing `gitdir: <repo>/.git/worktrees/<name>`, an **absolute
host path**. Bind-mounting only the workspace leaves that path missing inside the
container, so every git command fails with `fatal: not a git repository`
(exit 128). That silently disabled `git_commit`, `open_pr`, and the whole SDLC
graph whenever container mode was on — hardening and delivery were mutually
exclusive.

So before wrapping the workspace, the adapter asks git on the host for
`rev-parse --git-common-dir` (the repository git directory shared by every
worktree) and mounts it **at its own absolute path**, read-write. Same-path is
required, not cosmetic: the `gitdir:` link is recorded on disk as an absolute
path, so remapping it would break the very link we are honouring. One mount
covers both the worktree's own git dir (a child of the common dir) and the
shared object/ref store a commit writes into.

`config` and `hooks/` inside it are mounted back **read-only**. They can make git
run programs or redirect remotes, and every later run shares them. As a result
`git config` without `--global`, and `git checkout -b x origin/y` (which records
an upstream), fail inside the container.

#### Commit identity is explicit, never ambient

A container has no `~/.gitconfig`, so `git commit` refuses outright
(`*** Please tell me who you are.`). Rather than seed config into the image or
the shared repo, every commit passes the identity inline:

```
git -c user.name=<agent> -c user.email=<agent> commit -m …
```

`-c` scopes it to that one invocation, so nothing is written into the repository
humans also use. The identity is the **agent's own user record**, so `git log`
answers "which agent wrote this" the same way the audit trail does. Override
with `LUMEY_GIT_AUTHOR_NAME` / `LUMEY_GIT_AUTHOR_EMAIL` when commits must match
a bot account a forge already trusts.

This is a correctness *and* an attribution fix: in worktree mode commits
silently inherited whichever human's `~/.gitconfig` sat on the host, so an
agent's work was attributed to a person, differently on every machine.

What this does **not** widen: the mount is scoped to the git directory of the
repository the agent is already working in. The rest of the host — other repos,
`$HOME`, `~/.ssh`, other `.env` files — remains absent from the container's
filesystem, and the network stays severed. A workspace that is not a git repo
(a plain temp-dir sandbox) mounts nothing extra.

**Fail-closed:** before an untrusted run starts, the adapter probes the runtime
(`docker version`); if it's missing or the daemon is unreachable, the run
**fails with a clear error** instead of falling back to Mode 1. Untrusted
execution never silently loses its isolation.

### Configuration

| Env var | Default | Meaning |
|---|---|---|
| `LUMEY_SANDBOX_MODE` | `worktree` | Set to `container` to enable Mode 2. |
| `LUMEY_SANDBOX_IMAGE` | — (required in container mode) | Image agent commands run inside. Must carry the repo's toolchain (git, node, test runners, …). |
| `LUMEY_SANDBOX_NETWORK` | `none` | `none` / `bridge` / a named docker network. Keep `none` unless a run genuinely needs egress. |
| `LUMEY_SANDBOX_MEMORY` | `2g` | Per-command memory cap. |
| `LUMEY_SANDBOX_CPUS` | `2` | Per-command CPU cap. |
| `LUMEY_SANDBOX_PIDS` | `512` | Max processes per command. |
| `LUMEY_SANDBOX_USER` | the user Lumey runs as on Linux, otherwise `1000:1000` | `uid:gid` commands run as. It has to be able to write to the workspace. If Lumey itself runs as root, this stays `1000:1000`: set it to a user who owns the workspaces. |
| `LUMEY_SANDBOX_WRITABLE_ROOT` | unset | Set `true` to drop `--read-only` (rarely needed). |

---

## Honeypots: noticing what an agent tries

The sandbox limits what an agent can reach. Honeypots report what it tries. They
are on by default in both modes (`LUMEY_HONEYPOT_MODE`: `stop`, `alert` or `off`).

| Watched | How | Result |
|---|---|---|
| Decoy credentials | Two fake secret files per run, with new random tokens, in a directory git ignores. Opening one, or using its token anywhere, is a deliberate act. | **Run stopped** |
| Git redirection | A change to `url.*.insteadOf`, the origin URL, proxies, `sslVerify`, `sshCommand` or the workspace's `.git` link. | **Run stopped** |
| Real secrets | Shell commands or file paths naming other processes' env, SSH keys, cloud credentials or metadata, the Docker socket, or other runs' workspaces. | Call refused, alert sent |
| Symlink escapes | A file tool following a link out of the workspace. | Call refused, alert sent |
| Things honest work also does | A recursive search that passes over a decoy; tooling that installs git hooks. | Recorded only |

A stop fails the run, blocks its task so the scheduler cannot restart it, keeps
uncommitted work as evidence, and notifies the organization's admins and the
project's managers. Every finding is also a run step, a `kind=security` log line
and the `lumey_honeypot_findings_total` metric (rules in `prometheus-alerts.yml`).
Decoy tokens are removed from tool output before the model sees them.

Honeypots detect; they do not contain. The off-limits list matches command text,
so a command that builds a path at run time is not refused, and an agent that
recognises a decoy can avoid it. Reads that neither name a decoy nor print it are
only noticed on Linux filesystems that record access times.

---

## Honest limits & roadmap

- Host-process mode runs agent commands as the backend's own user. They can
  therefore reach whatever that user can, including `/proc/<pid>/environ` of the
  backend. Honeypots refuse the obvious attempts, but only container mode
  prevents them.
- In container mode the rest of the shared git directory (objects, refs, indexes)
  is still writable, so a hostile run can damage the cached clone. Deleting the
  clone under `<tmp>/lumey-repos` recovers it.

- Container mode uses the Docker CLI. A gVisor/Kata/Firecracker runtime (stronger
  kernel isolation) is a drop-in via the same seam but not yet a first-class,
  tested option here.
- The command-construction, config parsing, delegation, git same-path mounts, and
  fail-closed probe are unit-tested (`containerSandbox.test.ts`); an end-to-end
  run against a live Docker daemon is validated per-deployment, not in this
  repo's CI. Two scripts do that validation against a real daemon:
  `backend/scripts/isolation-check.ts` (asserts the host — other repos, `$HOME`,
  `~/.ssh`, the network — is unreachable) and `backend/scripts/worktree-check.ts`
  (asserts containerised `git status → branch → add → commit` works and the
  commit is visible from the host repo).
- Network policy is all-or-nothing per run (`--network none` vs a network); a
  per-destination egress allowlist would be a future refinement.

If your threat model requires isolation stronger than a hardened container (e.g.
fully multi-tenant untrusted code at scale), pair container mode with a
microVM/gVisor runtime and per-run network policy at the infrastructure layer.

Each of these hardening steps — live Docker-daemon validation in CI, a
per-destination egress allowlist, and a stronger (microVM/gVisor) runtime — is
designed, scoped, and effort-estimated (with its build *trigger*) in the
Scale & isolation roadmap.
