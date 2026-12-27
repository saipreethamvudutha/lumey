# Lumey v1 development plan

This file is the checkpoint for the v1 work. Anyone, person or agent, should be able to
pick up from here. Update it with every increment. Evidence goes next to the claim.

Branch: `release/v1-modernization`, cut from `main` at `64f579c`.

## Goal

Hire a small AI engineering team that lives on your computer. It runs on local models,
does real work in a real git repository, shows what it is doing, and asks before anything
leaves the machine.

## What the audit found (2026-12-27)

| Area | Found | Plan |
|---|---|---|
| Agent loop, budgets, approvals, sandbox, honeypots, receipts | Strong and tested | Keep, and build on it |
| Team work | `delegate` only: one agent, helpers with no identity, sharing one folder | Missions: planned steps, each a real run by a named agent in its own worktree |
| Agent identity | Agents are user rows with a policy. No character, personality or team | `AgentProfile` and `AgentTeam`, ten Lumeys |
| MCP | Nothing | Client, registry, approvals, history, and a server for outside clients |
| Hardware | Not detected; models named by hand | Detection, sized suggestions, download only on a click |
| Projects without GitHub | Work happened in a temp folder and was lost | A local git repository for each project |
| Windows | 6 failing tests, two of them real bugs | Fix the bugs, not the tests |
| Leftovers | Unused files and packages, old planning papers, an old seeded agent | Remove after tracing use |

## Decisions

1. **An agent is still a user row.** Runs, commits, audit and the off switch already hang off it.
   `AgentProfile` adds character, role, personality and MCP access. `AgentPolicy` stays the only
   place limits live.
2. **A mission is coordinated by code, not by a model.** The model proposes a plan and does the work.
   Order, retries, budgets, merges, tests and completion are decided by a state machine in the
   database, so a restart loses nothing and a model cannot declare itself done.
3. **One step, one run, one worktree.** Finished steps are merged into the mission branch with
   `git merge-tree`. A conflict sends the step back to run again on the new base.
4. **Tests are run by the platform.** An agent saying "tests pass" is never the evidence.
   Tests an agent wrote can agree with its own bug, so a reviewer also works out examples from the goal
   alone, without seeing the code, and the platform runs them (`backend/src/modules/team/goalExamples.ts`).
5. **Reviewers cannot review their own work,** and a missing verdict is never counted as approval.
6. **Character states come from run state only.** No timers that pretend.
7. **MCP servers are untrusted.** No agent can use a server until a person allows it, and every tool asks first until a person says otherwise.
8. **The official MCP SDK** (`@modelcontextprotocol/sdk`, MIT) is the one new runtime dependency.

## Work

Status: `[x]` done with evidence, `[~]` partly, `[ ]` open.

- [x] **Windows fixes and clean-up.** Two path bugs fixed. Simulated runtime, simulated pull requests, the reference agent and old branding removed. Two old names stay in applied database migrations, which must not be edited.
- [x] **Agents, teams, missions.** `backend/src/modules/team/`. Evidence: `missions.real.test.ts`, on real Postgres, git and processes: conflicts, failing tests, reviews, limits, cancel, restart, false claims of being done.
- [x] **MCP client, registry and server.** `backend/src/modules/mcp/`. Evidence: `mcp.real.test.ts`, with the official SDK on both sides.
- [x] **Characters and workspace.** Every state comes from run rows. Evidence: `crew.test.tsx`, `missions.real.test.ts`.
- [x] **Hardware detection and model setup.** `backend/src/modules/agent-runtime/localModels.ts`, the Models page, `npm run doctor`.
- [x] **Security and failure tests** for the new parts, in the two files above and in `docs/security/OWASP.md`.
- [x] **Real missions and benchmark.** `scripts/mission-benchmark.mjs`; results in `docs/architecture/local-model-performance.md`.
- [~] **Install, docs, release notes, demo.** See the acceptance list.

## Release acceptance

- [ ] A new user can install and start it by following the README
- [ ] Local inference works with no paid API
- [ ] Several agents finish a real task together
- [ ] MCP works end to end, both directions, against real peers
- [ ] A run and a mission can be watched, paused, cancelled and recovered after a restart
- [ ] Security boundaries have adversarial tests
- [ ] Unused code and old branding are gone
- [ ] Performance is measured, before and after
- [ ] Every button works; no number on screen is made up
- [ ] Docs match behaviour
- [ ] Demo recorded from the real app
- [ ] Owner approves the licence, the push and the release

## Known limitations

See the end of this file; kept current as work lands.
