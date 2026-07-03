# Durable Run Transcript

**What it is:** the agent loop's ground-truth conversation — the literal
`ChatMessage[]` the model saw (assistant turns, tool calls, tool results) —
persisted as the run executes, once per turn and at every park point.

**Why it matters, two ways:**

- **Resume foundation.** The [durable queue](DURABLE-QUEUE.md) keeps a run *alive*
  across a restart, but a run parked mid-loop (awaiting a human, or cut off) can
  only *continue* if its in-flight conversation survived. This is the exact state
  a rehydrate-and-continue reads from. Persisting it is slice 1 of resume;
  re-driving a parked run from it is the next slice.
- **Audit.** The raw model conversation is the ground truth behind the
  human-facing [step trace](../architecture/lumey-runtime-sdk-guide.md): what the
  agent actually said, every tool call's real arguments, every tool result.
  Distinct from — not redundant with — the RunStep trace (which summarizes each
  step as a titled line).

---

## How it's written

The `LoopController` takes an optional `snapshot(state)` sink. The native adapter
wires it to `saveTranscript(runId, …)`; the reference adapter and unit tests omit
it (the seam stays optional). The loop persists at two full-state points per turn:

- **After the assistant turn** — this is the exact state a *clarification-* or
  *approval-park* resumes from (the park await follows in the same turn, once the
  pending call is known).
- **After the tool results** — the completed turn; the state a *pause-park* at the
  next turn boundary resumes from.

Writes are **best-effort**: a failed persist is swallowed, never failing the run
(durability is a bonus here, not a run-correctness precondition). One row per run
(`RunTranscript`, 1:1 with `AgentRun`), upserted — so the stored transcript tracks
the live loop and is never more than a turn stale.

## Storage

`RunTranscript` — `messages` (JSONB: the `ChatMessage[]`) plus the loop's counters
(`turns`, `revisions`, and a token-usage snapshot). No side infrastructure; it
cascades with the run.

## API

`GET /api/v1/tasks/:id/runs/:runId/transcript` (authenticated, task-access-scoped,
same as the run's SDLC/receipt reads) → the stored transcript, or `null` until the
loop first writes one.

## UI

A collapsible **Conversation** panel on the run card (below the receipt). The
header summarizes it at a glance — *"6 messages · 3 turns · 2,160 tokens"* —
and expands to the full exchange: each message tagged by role (user / assistant /
tool), tool calls shown as `→ name(args)`, and tool results inline.

## Testing

- **Service** — `saveTranscript` upserts one row with messages + flattened
  counters (same state in create + update, idempotent); `getTranscript` reads it
  back, returns null when absent, tolerates a null messages column.
- **Loop** — the snapshot sink receives the *growing* conversation (monotonic,
  more than once), the final snapshot is the full transcript ending in the
  assistant's answer with the right turn count, and a **throwing snapshot never
  fails the run** (best-effort).

## Verified live

The full **store → API → UI** path, end to end against the running server:

- A realistic 6-message conversation written through the real `saveTranscript`
  service and read back via `getTranscript` (round-trip: 6 messages · 3 turns ·
  2,160 tokens).
- The authenticated `GET …/transcript` endpoint returns it (roles
  user/assistant/tool/assistant/tool/assistant).
- The **Conversation** panel renders it on the run card — header
  *"6 messages · 3 turns · 2,160 tokens"*, every message with its role, tool
  calls (`→ read_file({"path":"src/pages/Dashboard.tsx"})`), and results.

*(The loop → snapshot half is covered by unit tests, since it needs a model to
drive the loop and we don't run a live LLM in CI.)*

## Next: resuming a parked run

With the transcript durable, the remaining resume slice is to **re-drive** a
parked run from it: on wake (resume / answer / approve), re-enqueue the run so a
worker rehydrates the loop from the stored transcript and continues — turning
today's in-memory park into a queue operation that survives a restart. That also
routes the HITL wake signals through the durable queue instead of an in-process
rendezvous.
