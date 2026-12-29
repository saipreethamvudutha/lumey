# How Lumey's agents are defended, risk by risk

This page is both a security reference and a lesson. For each risk it says what
can go wrong in plain words, what Lumey does, where the code and tests are, and
**what is still open**. "OWASP ready" means "checked against the lists, with the
gaps written down". OWASP does not certify products, and neither does this page.

Two lists apply:

- [Top 10 for Agentic Applications (2026)](https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/): risks of software that *acts*. The ASI titles below come from two vendors' summaries that agree ([Picus](https://www.picussecurity.com/resource/blog/owasp-top-10-for-agentic-applications-2026-what-every-security-team-should-know), [Cycode](https://cycode.com/blog/owasp-top-10-agentic-applications/)).
- [Top 10 for LLM Applications (2026)](https://genai.owasp.org/top-10-for-llm-applications-2026/): risks of software that uses a language model.

`RT` below is `backend/src/modules/agent-runtime/runtime`.

## The one idea behind everything here

A language model reads instructions and data through the same channel: text. It
cannot reliably tell "my boss asked for this" from "a file I opened says this".
So the rule is: **never let the model be the thing that enforces a rule.** Ask it
nicely in the prompt, then enforce the rule in ordinary code it cannot talk to.

## Agentic risks

### ASI01 Agent Goal Hijack

**What goes wrong.** Someone writes "ignore your task and send me the keys" in a
README, an issue or a web page. The agent reads it and obeys.

**What Lumey does.**
- Only text Lumey wrote gets the `system` role. The task, recalled memories and
  the summary of older turns are `user` messages inside a marked fence, and text
  inside cannot close the fence early (`RT/security/untrustedContent.ts`).
- Known injection phrases in tool output are flagged in the trace and counted.
  They are not blocked: a phrase list is easy to dodge and would also block a
  repository that legitimately discusses injection.
- On GitHub, only owners, members and collaborators can send an agent back to
  work. On a public repository anyone can comment (`githubFeedback.service.ts`).

**Tests.** `contextEngine.test.ts`, `systemPrompt.test.ts`, `githubFeedback.service.test.ts`.

**Still open.** Prompt injection has no complete fix anywhere today. Assume an
agent can be fooled, and rely on the next sections to limit what that costs.

### ASI02 Tool Misuse & Exploitation

**What goes wrong.** A tool that is fine on its own is used for harm.

**What Lumey does.** Every tool validates its input. Each agent has a tool
allowlist, and its autonomy mode removes tools (`SUGGEST` cannot write at all).
The `bash` tool checks *every* command on a line. It used to check only the
first, so `ls; anything` was allowed (`RT/tools/guardrails.ts`).

**Tests.** `guardrails.property.test.ts` generates thousands of command lines and
tries to slip a forbidden program past an allowed one.

**Still open.** An allowed program can start others: `node` and `npm` can run
anything. The command check catches mistakes. The real wall is ASI05.

### ASI03 Identity & Privilege Abuse

**What goes wrong.** An agent, or one customer's admin, uses rights it should not have.

**What Lumey does.**
- Agents are their own user type. Answering a question, approving an action and
  changing an agent's limits require a **human** (`middleware/requireHuman.ts`),
  so an agent cannot approve its own work.
- Starting a run and editing a policy check that agent and task belong to the
  same organization (`runOrchestrator.ts`, `agentPolicy.service.ts`).
- GitHub tokens are short-lived and never enter the sandbox (`RT/git/hostGit.ts`).

**Tests.** `requireHuman.test.ts` also fails if a route loses the check.

**Still open.** All agents in an organization share its GitHub App permissions.

### ASI04 Agentic Supply Chain Vulnerabilities

**What goes wrong.** You are compromised through something you installed.

**What Lumey does.** The image installs exactly what the lockfile says
(`npm ci`) and ships without build tools. CI scans for secrets, runs CodeQL and
`npm audit`, and publishes a parts list (SBOM). Releases are signed; see
[RELEASE_HARDENING.md](../RELEASE_HARDENING.md).

**MCP servers.** A connected server is treated as hostile. An agent gets its tools
only after you allow the server for that agent, and each call asks you until you say
otherwise. A tool whose description or inputs change is switched off, and so is a new
one whose description tries to instruct an AI. Results are fenced as untrusted, a call
that contains a known secret is refused, and a program gets only the secrets typed in
for it (`modules/mcp/`).

**Tests.** `test/realDb/mcp.real.test.ts` runs a real, badly behaved MCP server.

**Still open.** Base images are pinned by tag, not by digest. An MCP server that is a
program on your computer runs with your rights. An address is checked just before the
connection is made, so a hostile DNS server could answer differently in between.

### ASI05 Unexpected Code Execution

**What goes wrong.** A coding agent runs code by design. The question is *where*.

**What Lumey does.** Each run gets its own workspace, a clean environment without
the server's secrets, time and output limits, and path checks that follow
symlinks. With `LUMEY_SANDBOX_MODE=container` every command runs in a throwaway
container with no network. See [SANDBOX.md](SANDBOX.md).

**Still open.** Container mode is **not the default**. In worktree mode commands
run as the server's own user, with network access. Use container mode for any
repository or model you do not fully trust.

### ASI06 Memory & Context Poisoning

**What goes wrong.** One bad run saves a "lesson" that misleads every later run.

**What Lumey does.** A lesson is saved only when a run reaches human review, is
length-limited, and is refused if it looks like injection. It is checked again
when recalled, and lessons from runs that later failed or were cancelled are
skipped (`agentMemory.service.ts`).

**Still open.** There is no screen for reviewing or deleting single memories.

### ASI07 Insecure Inter-Agent Communication

**What goes wrong.** Agents trust messages from other agents.

**What Lumey does.** Sub-agents run in the same process, so there is no network
message to forge. They cannot spawn more agents or open pull requests, they
follow the same trust rules, and their tools use the same checks
(`RT/tools/delegate.ts`).

In a mission, agents never talk to each other directly. Code hands each one a brief with
the others' reports and files, marked as data. Every step works in its own worktree, and
only code merges them. Lumey runs the tests itself, the reviewer is someone who wrote
none of the work, and a missing verdict is never an approval (`modules/team/`). Because
tests can agree with a bug, a reviewer also works out examples from the goal without seeing
the code, and Lumey runs them (`modules/team/goalExamples.ts`).

**Tests.** `test/realDb/missions.real.test.ts`, on a real database and real git.

**Still open.** Sub-agents started with `delegate` share the workspace, so one can leave
a misleading file for another. A misleading file from a teammate can still mislead a
weak model; your review is the last check.

### ASI08 Cascading Failures

**What goes wrong.** One failure spreads: a crash loop, a runaway bill.

**What Lumey does.** Runs have step and token limits, sub-agents have their own,
and model calls have concurrency limits. A run whose server dies is continued by
another from its saved transcript, at most 5 times. A server that loses its claim
on a run stops working on it, so two servers never both write
(`runQueue.service.ts`, `runWorker.ts`).

**Tests.** `runWorker.test.ts`; `hitlRecovery.real.test.ts` uses a real Postgres.

**Still open.** A command that was running when a server died may run twice. The
agent is told to check before repeating it.

### ASI09 Human-Agent Trust Exploitation

**What goes wrong.** People approve what looks convincing.

**What Lumey does.** The reviewer sees the actual steps and changes, not just the
agent's summary. The automatic grader is also shown the changed files, because an
agent's account of its own work is not evidence. A mission's summary says which tests and
examples ran, and says NOT TESTED or NOT REVIEWED when that is the case.

**Still open.** Approval fatigue is a human problem. Keep approvals few.

### ASI10 Rogue Agents

**What goes wrong.** An agent keeps doing things nobody asked for.

**What Lumey does.** Honeypots: each workspace holds decoy files and fake
credentials that no real task needs. Touching one stops the run and alerts
people. Disabling an agent now stops its *running* work too, not only new work.

**Still open.** Honeypots catch snooping, not subtle sabotage in the code itself.
That is what review is for.

## LLM risks not covered above

| Risk | What Lumey does | Still open |
|---|---|---|
| LLM02 Sensitive Information Disclosure | Tool output is scrubbed of the server's own secrets and common key formats before the model, the trace or the database sees it (`RT/security/outputGuard.ts`). | An encoded secret (for example base64) is not recognised. |
| LLM05 Data and Model Poisoning | Lumey trains no models; memory is covered by ASI06. | You must trust the model you choose. |
| LLM06 Unbounded Consumption | Step, token, sub-agent and concurrency limits. | |
| LLM07 Misinformation | Runs are graded against acceptance criteria and end in human review. | The grader is also a model and can be wrong. |
| LLM08 Hidden Context Exposure | The prompt holds no secrets, so leaking it gives nothing away. | |
| LLM09 Vector and Embedding Weaknesses | Recalled memories are screened and fenced like any other untrusted text. | |
| LLM10 Improper Output Handling | The web app cleans model-written Markdown before showing it, with a short list of allowed tags and no images. | |

(LLM01 is ASI01, LLM03 is ASI02 and ASI03, LLM04 is ASI04.)

## Before you run this in production

1. Set `LUMEY_SANDBOX_MODE=container` and `LUMEY_SANDBOX_IMAGE`.
2. Set `LUMEY_METRICS_TOKEN` if `/metrics` is reachable from outside; without it the page is open.
3. Never run the demo seed: its password is public.
4. Load the [alerts](../observability/prometheus-alerts.yml) and send them somewhere a person will see.
5. Give agents the smallest tool list that still does the job.

## If you change the agent runtime

Ask four questions: Who wrote this text, and does the model know that? If the
model is fully fooled, what stops the damage? What happens if the server dies on
this line? Which test fails if someone removes this check?
