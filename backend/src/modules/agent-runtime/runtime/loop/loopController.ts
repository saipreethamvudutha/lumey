/**
 * LoopController — the agentic loop, the piece that turns four components into a
 * working agent. Each iteration is one model turn:
 *
 *   assemble context → model.complete → record the turn → run any tool calls →
 *   append results → repeat, until the model stops, the budget runs out, the
 *   run is cancelled, or the model errors terminally.
 *
 * It owns the **safety rails** — a step ceiling and a token budget (the circuit
 * breaker against a runaway loop), cooperative cancellation, and turning a
 * terminal model error into a FAILED run rather than a crash. Every turn and
 * every tool result maps to a RunStep through the injected `RunRecorder`, so the
 * loop is observable, costed, and lands the run in the right lifecycle state by
 * construction.
 *
 * The recorder is a seam: in production it writes through the run service; in
 * tests it collects calls, so the loop is verified end-to-end with a mock model
 * over a *real* sandbox + tools + context engine.
 */
import { RunStatus, RunStepType } from '@prisma/client';
import { withSpan } from '../../../../observability/tracing';
import type { ModelClient, ChatMessage, ModelResponse, ModelLimits, ModelToolCall } from '../model/types';
import type { ToolRunner } from '../tools/toolRunner';
import type { ToolResult } from '../tools/types';
import type { ContextEngine } from '../context/contextEngine';
import { estimateMessagesTokens } from '../context/tokens';
import { streamComplete } from '../model/streamComplete';
import { isMalformedToolCallRejection, ModelAuthError, ModelBudgetError, ModelContextOverflowError, ModelRepeatingError } from '../model/errors';
import type { Sandbox } from '../sandbox/sandbox';
import type { PauseController } from './pauseController';
import { personMessage } from '../security/untrustedContent';
import { ASK_HUMAN_TOOL, CLARIFICATION_DEFERRAL } from '../tools/askHuman';

/** What people write to the agent while it works, and what it says back. */
export interface Conversation {
  /** What the run said when it last came to rest. Kept when a later message changed nothing. */
  summary(): Promise<string | null>;
  next(): Promise<readonly { id: string; from: string; text: string }[]>;
  /** The messages are in the saved conversation now. */
  read(ids: readonly string[]): Promise<void>;
  answer(text: string): Promise<void>;
  /** A question the agent now waits on, shown where people can answer it. */
  ask(question: string): Promise<void>;
}

const NOT_DONE = 'Lumey checked: no file was changed since the message, so the change you describe does not exist. Make it now with edit_file or write_file. If nothing needs to change, say only that. ';
/** Words that say a change was made. Only looked at when no file was touched, where they are untrue. */
const CLAIMS_A_CHANGE = /\b(?:renamed|changed|updated|modified|added|removed|deleted|replaced|fixed|created|implemented|applied|refactored|moved)\b/i;
const SAYS_NO_CHANGE = /\b(?:no|not|nothing|none|already|without)\b|n't\b/i;

const ANSWERED = 'Your answer was sent. No file has been changed since the message. If they asked for a change, make it now with your tools. If not, go on with the task where you left off. If everything was already finished, say so in one sentence and stop.';

export interface RunUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  /** Part of `inputTokens` the server had already read and reused. */
  readonly cachedInputTokens?: number;
}

const TAKEOVER = '[You are taking this task over from a smaller model that got stuck.]';
const takeoverMessage = (reason: string): string =>
  `${TAKEOVER} ${reason} Look at the current state of the workspace first, fix or replace what it did, and finish the task.`;

/** A person answered the step-up question while no server was running the loop: put the answer into the conversation, once. */
export function applyStepUpDecision(messages: readonly ChatMessage[], approved: boolean): readonly ChatMessage[] {
  const last = messages[messages.length - 1];
  if (last?.role === 'assistant' && last.toolCalls?.length) return messages; // parked on a call since then
  if (approved) {
    if (messages.some((m) => m.role === 'user' && m.content.startsWith(TAKEOVER))) return messages;
    return [...messages, { role: 'user', content: takeoverMessage('') }];
  }
  // Anything after the agent's last words (a reviewer's comment, say) is what it should act on instead.
  if (last?.role !== 'assistant') return messages;
  return [...messages, { role: 'user', content: '[A person decided to stay on the current model.] Say what is done and what is not, then stop.' }];
}

/** The action name on the approval that asks to continue a run on the hosted API model. */
export const STEP_UP_ACTION = 'use_api_model';

/** A stronger model this run may move to when the one it started on is stuck. */
export interface StepUp {
  /** Shown to the person asked, e.g. "glm-5.3 at openrouter.ai". */
  readonly label: string;
  /** Ask a person first, because the task and code leave this network. */
  readonly ask: boolean;
  /** Make the move. Returns the new model's limits, when known. */
  readonly activate: () => Promise<ModelLimits | undefined>;
}

export interface RunRecorder {
  step(input: { type: RunStepType; title: string; detail?: string; tool?: string; ok?: boolean; durationMs?: number }): Promise<void>;
  transition(to: RunStatus, opts?: { summary?: string; error?: string }): Promise<void>;
  usage(usage: RunUsage): Promise<void>;
}

export interface LoopBudget {
  /** Max model turns before the loop hands off to a human. Default 20. */
  readonly maxSteps?: number;
  /**
   * Ceiling on new tokens (prompt + completion) before hand-off. Default 200_000.
   * Every turn sends the conversation again; the part the server reports as reused
   * costs next to nothing, so it does not count.
   */
  readonly maxTokens?: number;
}

export interface OutcomeGrade {
  readonly passed: boolean;
  readonly feedback: string;
  /**
   * The grader could not reach a verdict (it errored, or answered something
   * that is neither PASS nor FAIL). Distinct from `passed: false`, which is a
   * real negative verdict the agent should revise against.
   *
   * A judge that cannot answer must never be recorded as a pass: this platform
   * sells an auditable account of what an agent did, and "graded, passed" when
   * no grading happened is a false entry in that account. It must also not
   * block — a flaky judge shouldn't fail a run that did good work — so an
   * inconclusive grade lets the run finish, but says so in the trace and in the
   * summary the reviewer reads.
   */
  readonly inconclusive?: boolean;
  /** The work is a file that was never written. */
  readonly needsFile?: boolean;
}

/** A human's verdict on a gated action (an approval request). */
export interface ApprovalDecision {
  readonly approved: boolean;
  /** Approver's note — especially the reason for a rejection (fed back to the agent). */
  readonly reason?: string;
}

/**
 * Grades the agent's final result against the task's done-criteria (Outcomes).
 * Injected by the adapter (which holds the acceptance criteria); the loop stays
 * criteria-agnostic.
 */
export type Grader = (finalAnswer: string, transcript: readonly ChatMessage[]) => Promise<OutcomeGrade>;

export const DELEGATE_TOOL = 'delegate';

const ASKED_TOO_SOON =
  'Not sent. You have not started the work yet, and you already have permission to do this work. Follow the instructions, decide small things yourself, and use your tools now. If you are still blocked after trying, ask again.';

/**
 * The agent has not done anything towards its task yet (for one that may write, reading
 * alone does not count), and it has been told so fewer than twice.
 */
function askedTooSoon(transcript: readonly ChatMessage[], canWrite: boolean): boolean {
  const results = transcript.filter((m) => m.role === 'tool');
  const tried = results.some((m) => m.content !== ASKED_TOO_SOON && (!canWrite || WRITE_TOOLS.has(m.name ?? '') || m.name === 'bash'));
  return !tried && results.filter((m) => m.content === ASKED_TOO_SOON).length < 2;
}

/** What a person already answered to this very question in this run. */
function earlierAnswer(transcript: readonly ChatMessage[], ask: ModelToolCall): string | undefined {
  const words = (args: string) => parseAskQuestion(args).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const now = words(ask.arguments);
  const ids = new Set(transcript.flatMap((m) => m.toolCalls ?? []).filter((c) => c.id !== ask.id && c.name === ASK_HUMAN_TOOL && words(c.arguments) === now).map((c) => c.id));
  return transcript.find((m) => m.role === 'tool' && !!m.toolCallId && ids.has(m.toolCallId) && m.content !== ASKED_TOO_SOON && m.content !== CLARIFICATION_DEFERRAL && !m.content.startsWith('You already asked this.'))?.content;
}

export interface LoopDeps {
  readonly model: ModelClient;
  readonly tools: ToolRunner;
  readonly context: ContextEngine;
  readonly sandbox: Sandbox;
  readonly recorder: RunRecorder;
  /** Told what the agent is doing as it happens: `thinking` or `tool:<name>`. */
  readonly onActivity?: (activity: string) => Promise<void>;
  /** Runs once the work is over and before the run says so. A failure here fails the run. */
  readonly beforeReview?: (summary: string, stoppedEarly: boolean) => Promise<void>;
  /**
   * Send back a question asked before anything was tried. Small models like to open with
   * "should I start?", and in a team that parks everyone behind it on a person.
   */
  readonly tryBeforeAsking?: boolean;
  /**
   * When work was sent back and the agent answered with code instead of writing it,
   * or its small edits keep failing, ask for that one file as JSON of a fixed shape and pass it to `write_file` like
   * any other call, limits and approvals included.
   */
  readonly takeShownFile?: boolean;
  readonly budget?: LoopBudget;
  readonly signal?: AbortSignal;
  /**
   * Why `signal` was aborted, when it was a security stop rather than a human
   * cancelling. The run then ends FAILED with this reason, not CANCELLED.
   */
  readonly stopReason?: () => string | undefined;
  /**
   * When set, the loop parks at each turn boundary while the controller is
   * paused — a human suspend/resume that keeps the transcript + sandbox alive.
   */
  readonly pause?: PauseController;
  /**
   * True when the abort means "stop here, someone else continues" rather than
   * "end the run". The loop then returns without recording an outcome.
   */
  readonly interrupted?: () => boolean;
  /**
   * When set, the agent may call `ask_human`: the loop opens a clarification,
   * parks the run on AWAITING_INPUT, and resumes with the returned answer
   * injected as the tool result. Resolves `null` if cancelled while waiting.
   */
  readonly clarify?: (question: string, signal?: AbortSignal) => Promise<string | null>;
  /**
   * Predicate: does a call to this tool need human approval before it runs?
   * Paired with {@link approve}; if either is missing, no action is gated.
   */
  readonly requiresApproval?: (toolName: string) => boolean;
  /**
   * Request human approval for a gated action: opens an approval, parks the run
   * on AWAITING_INPUT, and resolves the human's decision (or `null` if cancelled
   * while waiting). On approve the loop runs the action; on reject it refuses and
   * feeds the reason back to the agent.
   */
  readonly approve?: (request: { action: string; summary: string; detail?: string }, signal?: AbortSignal) => Promise<ApprovalDecision | null>;
  /**
   * Per-agent policy gate: return false for a tool the agent is not allowed to
   * use. A denied call is refused with an `ok:false` result the agent reads (it
   * never reaches the sandbox). Defence-in-depth — the adapter also filters the
   * advertised toolset, so a well-behaved model won't call a denied tool.
   */
  readonly isToolAllowed?: (toolName: string) => boolean;
  /** When set, grade the final result and revise on failure (Outcomes). */
  readonly grader?: Grader;
  /** What the grader is, for the record. */
  readonly graderName?: string;
  /**
   * When set, synthesise + persist a structured handoff packet (what changed /
   * unsure / needs / next action) as the run reaches AWAITING_REVIEW — the brief
   * a human reviewer reads. Best-effort: a failure never blocks reaching review.
   */
  readonly handoff?: (finalAnswer: string, transcript: readonly ChatMessage[]) => Promise<void>;
  /**
   * When set, assistant text is STREAMED: each incremental slice is handed to
   * this sink as it arrives (the adapter forwards it to an ephemeral SSE
   * event). The turn's result stays fully buffered via streamComplete, so tool
   * dispatch and budget accounting are identical to the non-streaming path.
   */
  readonly onAssistantDelta?: (delta: string) => void;
  /** When set, a run that gets stuck may continue once on a stronger model. */
  readonly stepUp?: StepUp;
  /** When set, people can write to the agent; it reads them between two turns. */
  readonly conversation?: Conversation;
  /** Max grade→revise cycles before handing off to a human. Default 2. */
  readonly maxRevisions?: number;
  /**
   * When set, persist the loop's transcript + counters as it runs — after each
   * turn and (implicitly) at every park point, since a park always follows an
   * assistant turn. This is the durable state a future resume rehydrates from,
   * and an auditable record of the raw model conversation. Best-effort: a failed
   * write is swallowed, never failing the run (durability is a bonus here, not a
   * correctness precondition). Optional — unit tests omit it.
   */
  readonly snapshot?: (state: LoopSnapshot) => Promise<void>;
  /**
   * Resume state — when set, the loop *continues* a prior run instead of starting
   * fresh: it seeds its transcript + counters from this checkpoint (the durable
   * transcript a `snapshot` wrote earlier) and picks up the agentic loop from
   * there. Used to rehydrate a run a restart interrupted. Shares the `LoopSnapshot`
   * shape so a stored transcript passes straight through. May also carry a pending
   * approval decision to resolve the gated call the run parked on.
   */
  readonly resume?: LoopResume;
}

export interface LoopOutcome {
  readonly status: RunStatus;
  readonly turns: number;
  readonly tokensUsed: number;
  /** Part of `tokensUsed` that was reused from the server's cache. */
  readonly cachedTokens?: number;
  readonly summary?: string;
}

/**
 * A point-in-time snapshot of the loop's resumable state, handed to the optional
 * {@link LoopDeps.snapshot} sink. `messages` is the ground-truth model
 * conversation; the counters mirror the loop's progress. Structurally matches the
 * transcript store's input so the adapter can pass it straight through.
 */
export interface LoopSnapshot {
  readonly messages: readonly ChatMessage[];
  readonly turns: number;
  readonly revisions: number;
  readonly usage: RunUsage;
}

/**
 * State to resume a run from. Extends a {@link LoopSnapshot} (the checkpoint to
 * continue from) with an optional **pending approval decision**: when the run
 * parked on a gated tool call awaiting a human, this carries the human's verdict
 * so the loop can resolve that call before continuing — running the gated tool on
 * approve, or injecting the rejection on reject. (A clarification answer needs no
 * such field: it is folded into the transcript before the run is re-queued.)
 */
export interface LoopResume extends LoopSnapshot {
  readonly pendingApproval?: { readonly approved: boolean; readonly reason?: string };
}

const DEFAULT_BUDGET = { maxSteps: 20, maxTokens: 200_000 } as const;
const DEFAULT_MAX_REVISIONS = 2;
/** How many length-truncated replies to nudge past before handing off. */
const MAX_LENGTH_NUDGES = 2;
/** A reply this long that arrives empty was a tool call the model server threw away. */
const LOST_CALL_TOKENS = 12;
const MAX_LOST_CALLS = 3;
const LOST_CALL = 'Your last tool call could not be read, because its JSON was not valid, so nothing was done. Send the tool call again. Inside a JSON string, write a line break as \\n and a quote as \\".';
/**
 * How many provider-rejected malformed tool calls to ask the model to repair.
 *
 * Bounded for the same reason every nudge is: a model that cannot produce a
 * valid call must fail the run rather than loop on the same mistake. Two is
 * enough for a transient slip and short of a pattern.
 */
const MAX_TOOL_CALL_REPAIRS = 2;
const MAX_UNSTICKS = 2;
/** More variety for the one reply after a model got stuck repeating itself. */
const UNSTICK_TEMPERATURE = 0.7;
/** Identical consecutive tool-call batches: warn after the 3rd, stop after the 5th. */
const REPEAT_WARN_AT = 2;
const REPEAT_STOP_AT = 4;
/**
 * Tool calls executed from a single turn. `maxSteps` bounds TURNS, so without
 * this one turn is unbounded work: a model emitting 5,000 calls got 5,000 tool
 * executions and 5,000 durable trace rows, whatever the step budget said.
 *
 * Generous against any legitimate batch — including a lead fanning out
 * `delegate` calls — and far below a flood. Excess calls are REFUSED, not
 * dropped: every call still receives a result, because a provider rejects an
 * assistant `tool_call` with no matching `tool` message, and a silently
 * discarded call would leave the agent believing work happened that never did.
 */
const MAX_TOOL_CALLS_PER_TURN = 32;
/** How often to shorten a prompt the server refused as too long. */
const MAX_OVERFLOW_RETRIES = 3;
const WRITE_TOOLS: ReadonlySet<string> = new Set(['write_file', 'edit_file']);
/** Tools that may change a file. */
const CAN_CHANGE: ReadonlySet<string> = new Set([...WRITE_TOOLS, 'bash', DELEGATE_TOOL]);
const SHOWN_NOT_WRITTEN =
  'Your answer contains code, but no file in the workspace was changed. If the task needs that change, make it now with write_file or edit_file and check the result. If it needs no change, say so.';
const FILE_SCHEMA = { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } as const;
const SHOWN_SO_GIVE = 'You showed code in your answer, but you did not write it to a file, so nothing changed. ';
const GIVE_THE_FILE =
  'Give the one file that needs to change now, as JSON: "path" is its path in the workspace and "content" is the complete new text of the file, not only the changed lines.';
/** A reply that hit the output limit is often the same lines over and over. Keep this much of it. */
const CUT_REPLY_CHARS = 2_000;
/** Moving with fewer steps left than this would only spend money. */
const MIN_STEPS_TO_MOVE = 3;
/** Sentinel prefix on a policy-denied tool result, so the trace can label it clearly. */
const POLICY_BLOCK_PREFIX = 'Blocked by agent policy:';

/** Map a tool name to the run-step type that best describes it on the trace. */
function stepTypeForTool(name: string, args: string): RunStepType {
  if (name === 'write_file' || name === 'edit_file') return RunStepType.EDIT;
  if (name === 'run_tests') return RunStepType.TEST;
  if (name === 'open_pr') return RunStepType.REVIEW_REQUEST;
  if (name === 'git_commit') return RunStepType.COMMAND;
  if (name === 'bash') return /\b(test|vitest|jest|spec)\b/.test(args) ? RunStepType.TEST : RunStepType.COMMAND;
  return RunStepType.TOOL_CALL;
}

/** Persisted-transcript cap per tool result — well above the prompt-assembly
 *  clip, well below the raw exec caps (~2MB) that would bloat every save. */
const TRANSCRIPT_TOOL_RESULT_CAP = 32_000;
function clipForTranscript(content: string): string {
  if (content.length <= TRANSCRIPT_TOOL_RESULT_CAP) return content;
  return `${content.slice(0, TRANSCRIPT_TOOL_RESULT_CAP)}\n…[tool output clipped at ${TRANSCRIPT_TOOL_RESULT_CAP} chars for the durable transcript]`;
}

function firstLine(text: string, max = 80): string {
  const line = text.trim().split('\n')[0] ?? '';
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

/** Said to the reviewer when the agent's own last test run did not pass. */
function failingNote(testsFailing: boolean): string {
  return testsFailing ? '\n\n[The last test run still FAILED.]' : '';
}

/** The multi-agent tool name — batched for parallel execution in runTools. */

/** Pull the `objective` out of a `delegate` call's raw JSON args, defensively. */
function parseDelegateObjective(rawArgs: string): string {
  try {
    const parsed = JSON.parse(rawArgs || '{}') as { objective?: unknown };
    return typeof parsed.objective === 'string' && parsed.objective.trim() ? parsed.objective.trim() : '(no objective)';
  } catch {
    return '(unparseable objective)';
  }
}

/** Pull the `question` out of an `ask_human` call's raw JSON args, defensively. */
function parseAskQuestion(rawArgs: string): string {
  try {
    const parsed = JSON.parse(rawArgs || '{}') as { question?: unknown };
    const q = typeof parsed.question === 'string' ? parsed.question.trim() : '';
    return q || 'The agent requested human input but provided no question.';
  } catch {
    return 'The agent requested human input but its question could not be parsed.';
  }
}

/** A human-readable one-liner of what a gated tool call wants to do (for the approval card). */
function approvalSummary(call: ModelToolCall): string {
  try {
    const args = JSON.parse(call.arguments || '{}') as Record<string, unknown>;
    if (typeof args.title === 'string' && args.title.trim()) return `${call.name}: ${args.title.trim()}`;
  } catch {
    /* fall through to the raw-args form */
  }
  return `${call.name} ${firstLine(call.arguments || '', 120)}`.trim();
}

/**
 * The tool result fed back to the agent when a human rejects a gated action.
 * Shared between the in-process reject (runTools) and the durable reject applied
 * on resume, so the transcript is identical either way.
 */
function rejectionResult(reason?: string): string {
  return `Human rejected this action${reason ? `: ${reason}` : ''}. Do not retry it; choose another approach or stop and request review.`;
}

export class LoopController {
  private readonly d: LoopDeps;
  private readonly maxSteps: number;
  private readonly maxTokens: number;
  private readonly maxRevisions: number;
  private steppedUp = false;

  constructor(deps: LoopDeps) {
    this.d = deps;
    this.maxSteps = deps.budget?.maxSteps ?? DEFAULT_BUDGET.maxSteps;
    this.maxTokens = deps.budget?.maxTokens ?? DEFAULT_BUDGET.maxTokens;
    this.maxRevisions = deps.maxRevisions ?? DEFAULT_MAX_REVISIONS;
  }

  async run(): Promise<LoopOutcome> {
    await this.d.recorder.transition(RunStatus.RUNNING);
    // Fresh run → empty state; resumed run → seed from the stored checkpoint and
    // continue the loop from there (the transcript is a complete conversation up
    // to a turn boundary, so the next model call is well-formed).
    const resume = this.d.resume;
    // Fresh run: seed a kickoff USER turn. The task lives in the context
    // engine's preamble, so an un-seeded transcript would send an all-`system` message array —
    // which real providers (Anthropic, strict OpenAI) reject with "at least one
    // non-system message is required". A resumed run already has a full
    // conversation, so it's left untouched.
    const transcript: ChatMessage[] = resume
      ? [...resume.messages]
      : [{ role: 'user', content: 'Begin. Complete the task in the task brief using the available tools, then stop and request review.' }];
    const usage = resume
      ? { ...resume.usage }
      : { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    let cached = resume?.usage.cachedInputTokens ?? 0;
    const spend = (): RunUsage => ({ ...usage, ...(cached ? { cachedInputTokens: cached } : {}) });
    let turns = resume?.turns ?? 0;
    let revisions = resume?.revisions ?? 0;
    // Degenerate-behavior guards (weak local models hit all three): truncated
    // replies, empty replies, and identical-tool-call spin. Deliberately NOT
    // part of the resumable snapshot — they are per-process heuristics.
    let lengthNudges = 0;
    let emptyNudges = 0;
    let lostCalls = 0;
    let toolRepairs = 0;
    let unsticks = 0;
    let stuck = false;
    let lastCallSignature = '';
    let repeatCount = 0;
    let overflows = 0;
    let testsFailing = false;

    // Stuck on this model: try the stronger one, if there is one. Null = there is not
    // (or a person said no), so carry on with handing over; otherwise the loop goes on.
    const stepUp = async (reason: string): Promise<LoopOutcome | 'continue' | null> => {
      if (!this.d.stepUp) return null;
      await this.persist(transcript, turns, revisions, spend()); // a restart while a person decides must lose nothing
      const moved = await this.tryStepUp(reason, turns, spend());
      if (moved !== true) return moved || null;
      lengthNudges = emptyNudges = lostCalls = toolRepairs = repeatCount = overflows = revisions = 0;
      lastCallSignature = '';
      transcript.push({
        role: 'user',
        content: takeoverMessage(reason),
      });
      await this.persist(transcript, turns, revisions, spend());
      return 'continue';
    };

    // Resuming a run that parked on a human approval: resolve the gated call the
    // transcript ends on before the loop proceeds — run it on approve, inject the
    // rejection on reject — so the conversation is complete and the next model
    // call is well-formed. (Only reached on a durable resume; the caller guarantees
    // the transcript ends with the single gated call.)
    if (resume?.pendingApproval) {
      await this.applyPendingApproval(transcript, resume.pendingApproval);
      await this.persist(transcript, turns, revisions, spend());
    }

    // Someone wrote and has no answer yet; and whether the agent used a tool since it read that, or since it came back.
    let owes = false;
    let workedSinceMessage = true;
    /** Null: nobody wrote. Else whether a file may have changed since. */
    let changedSinceMessage: boolean | null = null;
    let claimsChecked = 0;
    let workedSinceResume = false;
    const ended = transcript[transcript.length - 1];
    let sentBack = !!resume && ended?.role === 'assistant' && !ended.toolCalls?.length;
    /** Take in what people wrote. Only between turns, where the conversation is complete. */
    const hear = async (): Promise<boolean> => {
      const last = transcript[transcript.length - 1];
      if (!this.d.conversation || (last?.role === 'assistant' && last.toolCalls?.length)) return false;
      const waiting = await this.d.conversation.next().catch(() => []);
      // A message can already be here: the server stopped after saving it and before marking it read.
      const fresh = waiting.filter((m) => !transcript.some((t) => t.role === 'user' && t.content.includes(m.id)));
      for (const m of fresh) {
        transcript.push({ role: 'user', content: personMessage(m) });
        await this.d.recorder.step({ type: RunStepType.PLAN, title: `Message from ${m.from}`, detail: firstLine(m.text, 200) });
      }
      if (waiting.length) {
        await this.persist(transcript, turns, revisions, spend());
        await this.d.conversation.read(waiting.map((m) => m.id)).catch(() => undefined);
      }
      if (!fresh.length) return false;
      owes = true;
      workedSinceMessage = false;
      changedSinceMessage = false;
      claimsChecked = 0;
      repeatCount = 0;
      lastCallSignature = '';
      return true;
    };
    const reply = async (text: string): Promise<void> => {
      owes = false;
      await this.d.conversation?.answer(text).catch(() => undefined); // the answer is also in the trace
    };

    let stepLimit = this.maxSteps;
    let tokenLimit = this.maxTokens;
    // A person sent the work back with a message: it gets the usual limits again, counted from here.
    const called = !!resume && (await hear());
    sentBack &&= called;
    if (called) {
      stepLimit = turns + this.maxSteps;
      tokenLimit = usage.totalTokens - cached + this.maxTokens;
      revisions = 0;
    }

    /** Ask for a file, as JSON, on the next turn. */
    let wantFile = false;
    while (turns < stepLimit) {
      if (this.aborted()) return this.finishCancelled(turns, spend());
      // Turn boundary: if a human has paused this run, park here (transcript and
      // sandbox stay live) until resumed — or until a cancel aborts the wait,
      // which the abort re-check below then turns into a clean CANCELLED.
      // About to park on a pause → snapshot the workspace so the working-tree
      // edits survive if this process dies before the human resumes.
      if (this.d.pause?.isPaused()) await this.snapshotSandbox();
      await this.d.pause?.waitWhilePaused(this.d.signal);
      if (this.aborted()) return this.finishCancelled(turns, spend());
      await hear();
      turns++;

      // Observability (PR3): each turn's thinking phase (context assembly +
      // model completion) is a run.loop.turn span; the model.request span the
      // client creates nests inside it.
      await this.d.onActivity?.('thinking');
      const askingForFile = wantFile;
      wantFile = false;
      const unstick = stuck;
      stuck = false;
      let response;
      let assembled: readonly ChatMessage[] = [];
      try {
        response = await withSpan('run.loop.turn', { 'lumey.turn': turns }, async () => {
          assembled = await this.d.context.assemble(transcript);
          if (askingForFile) return asFileWrite(await this.d.model.complete({ messages: assembled, responseSchema: FILE_SCHEMA, temperature: 0, signal: this.d.signal }), turns);
          const turnReq = { messages: assembled, tools: this.d.tools.list(), signal: this.d.signal, ...(unstick ? { temperature: UNSTICK_TEMPERATURE } : {}) };
          // Streaming is an experience upgrade with a buffered-fallback inside
          // streamComplete — the loop's semantics don't change either way.
          return this.d.onAssistantDelta
            ? streamComplete(this.d.model, turnReq, this.d.onAssistantDelta)
            : this.d.model.complete(turnReq);
        });
      } catch (e) {
        if (this.aborted()) return this.finishCancelled(turns, spend());

        // Too long for the model's window: compact harder and send the turn again.
        // Not a turn the agent used, so it does not count as one.
        if (e instanceof ModelContextOverflowError && overflows < MAX_OVERFLOW_RETRIES && this.d.context.tighten()) {
          overflows++;
          turns--;
          await this.d.recorder.step({
            type: RunStepType.PLAN,
            title: 'The conversation outgrew the model — compacting it and trying again',
            detail: firstLine(e.message, 200),
          });
          continue;
        }

        /*
         * A provider that validates tool calls server-side rejects the WHOLE
         * request when the model emits a malformed one, so the call never
         * reaches this runtime and cannot become the `ok:false` result the
         * agent would normally read and correct. The turn dies, and with it
         * work that was often nearly finished.
         *
         * Treat it as what it is — ordinary model error — and hand the model
         * the correction the provider refused to let us deliver. Bounded like
         * every other nudge, so a model that cannot produce a valid call fails
         * the run instead of looping on the same mistake.
         *
         * No usage is added: the rejected request returned none. The provider
         * may well have billed it, but counting tokens we never observed would
         * be inventing a number, and an under-count we can explain beats a
         * fabricated one.
         */
        if (e instanceof ModelRepeatingError && unsticks < MAX_UNSTICKS) {
          unsticks++;
          stuck = true;
          await this.d.recorder.step({ type: RunStepType.PLAN, title: `The model got stuck repeating itself — asking it to go on differently (${unsticks}/${MAX_UNSTICKS})` });
          transcript.push({ role: 'user', content: 'Your last reply was stopped because it repeated the same text over and over. Do not write it again. Make one tool call that moves the work on, and keep it short.' });
          await this.persist(transcript, turns, revisions, spend());
          continue;
        }

        if (isMalformedToolCallRejection(e) && toolRepairs < MAX_TOOL_CALL_REPAIRS) {
          toolRepairs++;
          const detail = e instanceof Error ? firstLine(e.message, 300) : String(e);
          await this.d.recorder.step({
            type: RunStepType.TOOL_CALL,
            title: `Provider rejected a malformed tool call — asking the model to retry (${toolRepairs}/${MAX_TOOL_CALL_REPAIRS})`,
            detail,
          });
          transcript.push({
            role: 'user',
            content:
              'Your last tool call was rejected by the model provider before it reached the tools, because its arguments did not match the tool\'s schema. ' +
              `The provider said: ${detail}\n\n` +
              'Re-issue the call using only the tools and parameters listed in your instructions, including every required parameter and no others. ' +
              'If you cannot, continue without that tool.',
          });
          await this.persist(transcript, turns, revisions, spend());
          continue;
        }

        // A refused key or a spent budget needs a person, not another model.
        if (!(e instanceof ModelAuthError) && !(e instanceof ModelBudgetError)) {
          const next = await stepUp(`the model could not answer (${firstLine(e instanceof Error ? e.message : String(e), 160)}).`);
          if (next === 'continue') continue;
          if (next) return next;
        }
        return this.finishFailed(turns, spend(), e);
      }
      overflows = 0;
      if (response.usage.totalTokens > 0) {
        this.d.context.observe(assembled, response.usage.promptTokens);
        cached += Math.min(response.usage.cachedInputTokens ?? 0, response.usage.promptTokens);
        usage.inputTokens += response.usage.promptTokens;
        usage.outputTokens += response.usage.completionTokens;
        usage.totalTokens += response.usage.totalTokens;
      } else {
        // Some local servers omit `usage` — zeros here would let the token
        // budget never bind. Fall back to the heuristic estimator.
        const inTok = estimateMessagesTokens(assembled);
        const outTok = estimateMessagesTokens([
          { role: 'assistant', content: response.content + response.toolCalls.map((c) => c.arguments).join('') },
        ]);
        usage.inputTokens += inTok;
        usage.outputTokens += outTok;
        usage.totalTokens += inTok + outTok;
      }

      const cutShort = response.finishReason === 'length' && response.content.length > CUT_REPLY_CHARS;
      transcript.push({
        role: 'assistant',
        content: cutShort ? `${response.content.slice(0, CUT_REPLY_CHARS)}\n[the rest was cut]` : response.content,
        ...(response.toolCalls.length ? { toolCalls: response.toolCalls } : {}),
        ...(response.toolCalls.length && response.reasoning ? { reasoning: response.reasoning } : {}),
      });
      // Persist now: this assistant turn is the exact state a clarification- or
      // approval-park would resume from (the park await follows below, in the same
      // turn, once the pending call is known).
      await this.persist(transcript, turns, revisions, spend());

      // The provider's safety filter stopped the reply. What arrived is a fragment:
      // run none of its calls, and never describe the task as finished.
      if (response.finishReason === 'content_filter') {
        for (const call of response.toolCalls) {
          transcript.push({ role: 'tool', content: 'Not executed: the reply was stopped by the model provider.', toolCallId: call.id, name: call.name });
        }
        await this.persist(transcript, turns, revisions, spend());
        return this.finishAwaitingReview(
          turns,
          spend(),
          `NOT FINISHED: the model provider's safety filter stopped the reply${response.content.trim() ? ` after "${firstLine(response.content, 120)}"` : ''}. Check the work so far, then reword the task or use another model.`,
          transcript,
        );
      }

      // A length-truncated reply is not a final answer and its tool calls are
      // not safe to execute (arguments may be cut mid-JSON). Close the wire
      // format (every call needs a result), nudge, and let the model continue.
      if (response.finishReason === 'length') {
        if (lengthNudges < MAX_LENGTH_NUDGES) {
          lengthNudges++;
          await this.d.recorder.step({
            type: RunStepType.PLAN,
            title: 'Reply truncated by the output limit — asking the model to continue',
            detail: `finishReason=length (nudge ${lengthNudges}/${MAX_LENGTH_NUDGES})`,
          });
          for (const call of response.toolCalls) {
            transcript.push({
              role: 'tool',
              content: 'This tool call was truncated mid-generation and was NOT executed. Re-issue it in full.',
              toolCallId: call.id,
              name: call.name,
            });
          }
          transcript.push({
            role: 'user',
            content: 'Your reply was cut off by the output limit. Continue from where it stopped — re-issue any truncated tool call in full, or state your final summary concisely.',
          });
          await this.persist(transcript, turns, revisions, spend());
          continue;
        }
        for (const call of response.toolCalls) {
          transcript.push({ role: 'tool', content: 'This tool call was truncated and was NOT executed.', toolCallId: call.id, name: call.name });
        }
        const next = await stepUp('its replies kept getting cut off.');
        if (next === 'continue') continue;
        if (next) return next;
        return this.finishAwaitingReview(
          turns,
          spend(),
          `The model's replies kept exceeding the output limit (${MAX_LENGTH_NUDGES} continuation attempts); handing to human for review.`,
          transcript,
        );
      }
      lengthNudges = 0;

      // No tool calls ⇒ the model has produced its final answer / review request.
      if (response.toolCalls.length === 0) {
        // …or the stream was cut off before it could ask for anything. Those
        // are indistinguishable by tool-call count alone, so say which one the
        // evidence supports rather than letting a truncation be filed as a
        // finished answer. This does not block: the run still concludes and a
        // human still reviews. It only refuses to describe an unobserved stop
        // as a deliberate one.
        if (response.finishReason === 'unknown' && response.content.trim()) {
          await this.d.recorder.step({
            type: RunStepType.REVIEW_REQUEST,
            title: 'NOT VERIFIED: the model stream ended without a terminal reason',
            detail:
              'The response below may be truncated — no finish_reason arrived, so this is not known to be the agent\'s complete answer. Treat it as partial until reviewed.',
          });
        }
        // It wrote something, yet nothing came: Ollama drops a tool call whose JSON it cannot read.
        // Told what went wrong, a small model gets it right; told only "your reply was empty", it repeats it.
        if (!response.content.trim() && !response.reasoning && (response.usage?.completionTokens ?? 0) >= LOST_CALL_TOKENS && lostCalls < MAX_LOST_CALLS) {
          lostCalls++;
          await this.d.recorder.step({ type: RunStepType.PLAN, title: 'The model server could not read a tool call — asking for it again' });
          transcript.push({ role: 'user', content: LOST_CALL });
          await this.persist(transcript, turns, revisions, spend());
          continue;
        }
        // An empty reply (no content, no calls) is a stutter, not an answer —
        // common on template-mismatched local models. Nudge once.
        if (!response.content.trim() && emptyNudges < 1) {
          emptyNudges++;
          transcript.push({
            role: 'user',
            content: 'Your reply was empty. Either call a tool to continue the work, or write your final summary for human review.',
          });
          await this.persist(transcript, turns, revisions, spend());
          continue;
        }
        if (!response.content.trim()) {
          const next = await stepUp('it stopped answering.');
          if (next === 'continue') continue;
          if (next) return next;
        }
        if (owes && response.content.trim()) {
          await reply(response.content);
          // Only words so far. Whether that was all they wanted is for the agent to say.
          if (!workedSinceMessage) {
            transcript.push({ role: 'user', content: ANSWERED });
            await this.persist(transcript, turns, revisions, spend());
            continue;
          }
        }
        if (await hear()) continue; // written while it was finishing
        // It says it made the change people asked for, and no file was touched.
        if (changedSinceMessage === false && this.canWrite() && CLAIMS_A_CHANGE.test(response.content) && !SAYS_NO_CHANGE.test(response.content)) {
          if (claimsChecked++ < 1) {
            wantFile = !!this.d.takeShownFile;
            transcript.push({ role: 'user', content: NOT_DONE + (wantFile ? GIVE_THE_FILE : '') });
            await this.d.recorder.step({ type: RunStepType.PLAN, title: 'The agent said it made the change, but no file changed — asking it to make it' });
            await this.persist(transcript, turns, revisions, spend());
            continue;
          }
          await this.d.recorder.step({ type: RunStepType.PLAN, title: 'NOT DONE: no file changed after the message' });
          await this.d.conversation?.answer('No file was changed after your message. If you asked for a change, it is not made.').catch(() => undefined);
          response = { ...response, content: `NOT DONE: the agent described a change after the last message, but no file was changed.\n\n${response.content}` };
        }
        // It came back for a question and changed nothing: what it delivered before still stands.
        if (sentBack && !workedSinceResume) return this.finishAwaitingReview(turns, spend(), (await this.d.conversation?.summary().catch(() => null)) || response.content, undefined, true);
        // Silence is not a result, so nobody grades it or calls it complete.
        if (!response.content.trim()) return this.finishAwaitingReview(turns, spend(), `NOT FINISHED: the model stopped answering. Check the work so far, then run it again or use a stronger model.${failingNote(testsFailing)}`, transcript);
        // Smaller models often show the fix in their answer and never write it to a file.
        if (this.showedButDidNotWrite(response.content, transcript)) {
          transcript.push({ role: 'user', content: SHOWN_NOT_WRITTEN });
          await this.d.recorder.step({ type: RunStepType.PLAN, title: 'The agent showed code but changed no file — asking it to make the change' });
          await this.persist(transcript, turns, revisions, spend());
          continue;
        }
        // The agent says it is done, but the last test run it made says otherwise.
        if (testsFailing) {
          const next = await stepUp('it finished while the tests were still failing.');
          if (next === 'continue') continue;
          if (next) return next;
        }
        if (this.d.grader) {
          const grade = await this.d.grader(response.content, transcript);
          const verdict = grade.inconclusive ? 'not graded' : grade.passed ? 'pass' : 'revise';
          await this.d.recorder.step({
            type: RunStepType.TEST,
            title: `${this.d.graderName ?? 'Self-grade vs acceptance criteria'}: ${verdict}`,
            detail: firstLine(grade.feedback, 200),
          });
          // An inconclusive grade never drives a revision: there is no verdict to
          // revise against, and burning the step budget re-asking a judge that
          // just failed only costs the run turns it needs for real work.
          if (!grade.passed && !grade.inconclusive && revisions < this.maxRevisions) {
            revisions++;
            transcript.push({
              role: 'user',
              content: `Your result does not yet satisfy the acceptance criteria. ${grade.feedback}\nRevise the work and continue.`,
            });
            const shown = response.content.includes('```') && !wroteSinceAsked(transcript);
            // After two tries, small edits are not getting there: a whole new file often does.
            if (this.d.takeShownFile && this.canWrite() && (shown || grade.needsFile || revisions > 2)) {
              wantFile = true;
              transcript.push({ role: 'user', content: shown ? SHOWN_SO_GIVE + GIVE_THE_FILE : GIVE_THE_FILE });
              await this.d.recorder.step({ type: RunStepType.PLAN, title: shown ? 'The agent showed code but changed no file — asking for the file itself' : grade.needsFile ? 'The planned file is missing — asking for it' : 'Small changes did not fix it — asking for the whole file' });
            }
            continue; // iterate → grade → revise
          }
          if (!grade.passed && !grade.inconclusive) {
            const next = await stepUp(`the result still fails the acceptance criteria (${firstLine(grade.feedback, 160)}).`);
            if (next === 'continue') continue;
            if (next) return next;
          }
          // The reviewer must be able to tell "a judge checked this and was
          // satisfied" apart from "nothing checked this" — so an inconclusive
          // grade is called out rather than silently reading as a pass.
          const summary = grade.inconclusive
            ? `${response.content}\n\n[Outcome grading: NOT VERIFIED — ${firstLine(grade.feedback, 160)}. Review against the acceptance criteria yourself.]`
            : grade.passed
              ? response.content || 'Run complete; awaiting human review.'
              : `${response.content}\n\n[Outcome grading: handed to human after ${revisions} revision attempt(s) — ${firstLine(grade.feedback, 160)}]`;
          return this.finishAwaitingReview(turns, spend(), summary + failingNote(testsFailing), transcript, true);
        }
        const answer = response.content.trim() ? response.content : 'The agent stopped without a final answer. Check what it changed.';
        return this.finishAwaitingReview(turns, spend(), answer + failingNote(testsFailing), transcript, !!response.content.trim());
      }

      if (response.content.trim()) {
        await this.d.recorder.step({ type: RunStepType.PLAN, title: firstLine(response.content), detail: response.content });
        if (owes) await reply(response.content);
      }
      workedSinceMessage = workedSinceResume = true;

      // Human-in-the-loop: if the agent asked a question this turn, park on it
      // (record it, park AWAITING_INPUT, resume with the answer) instead of
      // dispatching tools to the sandbox. Honour the policy gate — a policy that
      // excludes ask_human shouldn't be able to park the run on a human via a
      // hallucinated call (it falls through to runTools, which refuses it).
      const askAllowed = this.d.isToolAllowed ? this.d.isToolAllowed(ASK_HUMAN_TOOL) : true;
      const askCall = this.d.clarify && askAllowed ? response.toolCalls.find((c) => c.name === ASK_HUMAN_TOOL) : undefined;
      if (askCall && this.d.tryBeforeAsking && askedTooSoon(transcript, this.canWrite())) {
        await this.d.recorder.step({ type: RunStepType.TOOL_CALL, title: 'Question sent back: work not started yet', detail: firstLine(parseAskQuestion(askCall.arguments), 200) });
        for (const call of response.toolCalls) transcript.push({ role: 'tool', content: call === askCall ? ASKED_TOO_SOON : CLARIFICATION_DEFERRAL, toolCallId: call.id, name: call.name });
        continue;
      }
      const before = askCall && earlierAnswer(transcript, askCall);
      if (before) {
        await this.d.recorder.step({ type: RunStepType.TOOL_CALL, title: 'Same question again: the earlier answer was repeated', detail: firstLine(before, 200) });
        for (const call of response.toolCalls) transcript.push({ role: 'tool', content: call === askCall ? `You already asked this. The answer was: ${before}\nAct on it now.` : CLARIFICATION_DEFERRAL, toolCallId: call.id, name: call.name });
        continue;
      }
      if (askCall) {
        const cancelled = await this.handleClarification(response.toolCalls, askCall, transcript, turns, spend());
        if (cancelled) return cancelled;
        continue;
      }

      // No-progress detection: a weak model re-issuing the exact same call
      // batch turn after turn burns the whole step budget on nothing.
      const callSignature = response.toolCalls.map((c) => `${c.name}(${c.arguments})`).join('|');
      repeatCount = callSignature === lastCallSignature ? repeatCount + 1 : 0;
      lastCallSignature = callSignature;
      if (repeatCount >= REPEAT_STOP_AT) {
        for (const call of response.toolCalls) {
          transcript.push({ role: 'tool', content: 'Not executed: the same call was already made several times in a row.', toolCallId: call.id, name: call.name });
        }
        const next = await stepUp('it kept repeating the same step.');
        if (next === 'continue') continue;
        if (next) return next;
        return this.finishAwaitingReview(
          turns,
          spend(),
          `Stopped after ${repeatCount + 1} identical consecutive tool-call turns (no progress); handing to human for review.`,
          transcript,
        );
      }

      const gated = await this.runTools(response.toolCalls, turns, spend());
      if (!Array.isArray(gated)) return gated; // cancelled during an approval wait
      const results = gated;
      await this.recordToolResults(response.toolCalls, results);
      results.forEach((r, i) => {
        // Cap what enters the durable transcript: a bash result can carry ~2MB;
        // the prompt assembly clips far below this anyway, and the transcript
        // is re-serialized every turn.
        transcript.push({ role: 'tool', content: clipForTranscript(r.content), toolCallId: response.toolCalls[i].id, name: r.name });
        // A delegated sub-agent's spend counts against the LEAD's budget —
        // otherwise 20 delegate calls × 60k worker tokens escapes the ceiling.
        const sub = r.data as { tokens?: unknown; cachedTokens?: unknown; ok?: unknown } | null | undefined;
        const subTokens = sub?.tokens;
        if (changedSinceMessage === false && CAN_CHANGE.has(r.name) && r.ok) changedSinceMessage = true;
        if (r.name === 'run_tests' && typeof sub?.ok === 'boolean') testsFailing = !sub.ok;
        if (r.name === DELEGATE_TOOL && typeof subTokens === 'number' && subTokens > 0) {
          usage.totalTokens += subTokens;
          usage.outputTokens += subTokens;
          if (typeof sub?.cachedTokens === 'number') cached += Math.min(Math.max(0, sub.cachedTokens), subTokens);
        }
      });
      if (repeatCount === REPEAT_WARN_AT) {
        transcript.push({
          role: 'user',
          content: 'You have issued the exact same tool call(s) three turns in a row. Repeating them again will not change the result — change your approach, or stop and write your summary for review.',
        });
      }
      // Persist the completed turn (assistant + tool results). This is the state a
      // pause-park at the next turn boundary would resume from.
      await this.persist(transcript, turns, revisions, spend());

      if (usage.totalTokens - cached >= tokenLimit) {
        return this.finishAwaitingReview(turns, spend(), `Reached the token budget (${this.maxTokens}) after ${turns} turn(s); handing to human for review.`, transcript);
      }
    }

    return this.finishAwaitingReview(turns, spend(), `Reached the ${this.maxSteps}-step ceiling; handing to human for review.`, transcript);
  }

  private canWrite(): boolean {
    return this.d.tools.list().some((t) => WRITE_TOOLS.has(t.name));
  }

  /** A final answer with a code block, from a run that could write files and never tried to. Asked once. */
  private showedButDidNotWrite(answer: string, transcript: readonly ChatMessage[]): boolean {
    if (!answer.includes('```') || !this.canWrite()) return false;
    return !transcript.some((m) => m.content === SHOWN_NOT_WRITTEN || m.toolCalls?.some((c) => WRITE_TOOLS.has(c.name) || c.name === DELEGATE_TOOL));
  }

  /**
   * Move a stuck run to the stronger model, once, asking a person first when the
   * organization wants that. True = moved; false = no; an outcome = cancelled meanwhile.
   */
  private async tryStepUp(reason: string, turns: number, usage: RunUsage): Promise<LoopOutcome | boolean> {
    const up = this.d.stepUp;
    if (!up || this.steppedUp || turns > this.maxSteps - MIN_STEPS_TO_MOVE || this.aborted()) return false;
    this.steppedUp = true;
    if (up.ask) {
      if (!this.d.approve) return false;
      const summary = `The local model got stuck: ${reason} Continue with ${up.label}?`;
      await this.d.recorder.step({ type: RunStepType.REVIEW_REQUEST, title: `Asking to continue on ${up.label}`, detail: firstLine(reason, 200) });
      await this.d.recorder.transition(RunStatus.AWAITING_INPUT, { summary: firstLine(summary, 200) });
      await this.snapshotSandbox();
      const decision = await this.d.approve(
        { action: STEP_UP_ACTION, summary, detail: `If you approve, the task and the project files the agent reads are sent to ${up.label}, and the provider may charge for it. If you decline, the run comes to you for review as it is.` },
        this.d.signal,
      );
      if (decision === null) return this.finishCancelled(turns, usage);
      await this.d.recorder.transition(RunStatus.RUNNING);
      if (!decision.approved) {
        await this.d.recorder.step({ type: RunStepType.PLAN, title: 'Staying on the local model', ...(decision.reason ? { detail: firstLine(decision.reason, 200) } : {}) });
        return false;
      }
    }
    try {
      const limits = await up.activate();
      if (limits) this.d.context.retarget(limits);
    } catch (e) {
      await this.d.recorder.step({ type: RunStepType.PLAN, title: `Could not continue on ${up.label}`, detail: firstLine(e instanceof Error ? e.message : String(e), 200) });
      return false;
    }
    await this.d.recorder.step({ type: RunStepType.PLAN, title: `Continuing on ${up.label}`, detail: firstLine(reason, 200) });
    return true;
  }

  /**
   * Park the run on an agent-raised question. Records the ask, transitions to
   * AWAITING_INPUT, and awaits the human answer (via the injected `clarify`
   * gate). On answer: transitions back to RUNNING and injects the answer as the
   * `ask_human` tool result so the model continues with it in context. On a
   * cancel while waiting (`null`): finishes the run CANCELLED.
   *
   * Every tool call this turn still needs a matching result or the transcript is
   * invalid, so any sibling calls made alongside `ask_human` are answered with a
   * deferral note (the model re-issues them next turn).
   */
  private async handleClarification(
    calls: readonly ModelToolCall[],
    askCall: ModelToolCall,
    transcript: ChatMessage[],
    turns: number,
    usage: RunUsage,
  ): Promise<LoopOutcome | null> {
    const question = parseAskQuestion(askCall.arguments);
    await this.d.recorder.step({ type: RunStepType.TOOL_CALL, title: 'ask_human', detail: firstLine(question, 200) });
    await this.d.recorder.transition(RunStatus.AWAITING_INPUT, { summary: firstLine(question, 200) });

    await this.snapshotSandbox(); // preserve working-tree edits across a possible restart while parked
    await this.d.conversation?.ask(question).catch(() => undefined);
    const answer = await this.d.clarify!(question, this.d.signal);
    if (answer === null) return this.finishCancelled(turns, usage); // cancelled while waiting

    await this.d.recorder.step({ type: RunStepType.PLAN, title: 'Human answered', detail: firstLine(answer, 200) });
    await this.d.recorder.transition(RunStatus.RUNNING);

    for (const call of calls) {
      transcript.push({
        role: 'tool',
        content: call === askCall ? answer : CLARIFICATION_DEFERRAL,
        toolCallId: call.id,
        name: call.name,
      });
    }
    return null;
  }

  /**
   * Run a turn's tool calls in order, gating any that need human approval. A
   * gated call parks the run on AWAITING_INPUT until a human decides: approve →
   * the call runs normally; reject → it is refused with an `ok:false` result the
   * agent reads and reacts to (no retry); cancel-while-waiting → the run ends
   * CANCELLED (returned as a LoopOutcome so the caller stops the loop). Ungated
   * calls run straight through — sequentially, EXCEPT consecutive `delegate`
   * calls, which run in parallel: each sub-agent has its own isolated context
   * and they share the workspace deliberately, so a lead fanning out N
   * independent objectives should pay one worker's wall-clock, not N.
   */
  private async runTools(calls: readonly ModelToolCall[], turns: number, usage: RunUsage): Promise<ToolResult[] | LoopOutcome> {
    const ctx = { sandbox: this.d.sandbox, signal: this.d.signal };
    const results: ToolResult[] = [];
    for (let i = 0; i < calls.length; i++) {
      const call = calls[i];
      // Batch ceiling before anything else: past the cap nothing is executed,
      // but a result is still produced so the wire stays valid and the agent is
      // told plainly which of its calls did not run.
      if (i >= MAX_TOOL_CALLS_PER_TURN) {
        results.push({
          callId: call.id,
          name: call.name,
          ok: false,
          content: `${POLICY_BLOCK_PREFIX} this turn requested ${calls.length} tool calls; only the first ${MAX_TOOL_CALLS_PER_TURN} were run. Re-issue the remaining work in smaller batches.`,
          durationMs: 0,
        });
        continue;
      }
      // Policy gate first — a denied tool never runs and never needs approval.
      if (this.d.isToolAllowed && !this.d.isToolAllowed(call.name)) {
        results.push({
          callId: call.id,
          name: call.name,
          ok: false,
          content: `${POLICY_BLOCK_PREFIX} "${call.name}" is not in this agent's allowed tools. Use a permitted tool or stop and request review.`,
          durationMs: 0,
        });
        continue;
      }
      if (this.d.approve && this.d.requiresApproval?.(call.name)) {
        const decision = await this.handleApproval(call);
        if (decision === null) return this.finishCancelled(turns, usage); // cancelled while waiting
        if (!decision.approved) {
          results.push({
            callId: call.id,
            name: call.name,
            ok: false,
            content: rejectionResult(decision.reason),
            durationMs: 0,
          });
          continue;
        }
        // approved — fall through and run the action
      }

      // Parallel delegation: batch the consecutive delegate calls from here.
      // (Gates were already cleared for `delegate`; they depend only on the
      // tool name, so they hold for every call in the batch.)
      if (call.name === DELEGATE_TOOL && i + 1 < calls.length && calls[i + 1].name === DELEGATE_TOOL) {
        const batch: ModelToolCall[] = [call];
        while (i + 1 < calls.length && calls[i + 1].name === DELEGATE_TOOL) batch.push(calls[++i]);
        await this.d.recorder.step({
          type: RunStepType.PLAN,
          title: `Delegating ${batch.length} sub-agents in parallel`,
          detail: batch.map((c) => firstLine(parseDelegateObjective(c.arguments), 80)).join(' | '),
        });
        results.push(...(await Promise.all(batch.map((c) => this.d.tools.run(c, ctx)))));
        continue;
      }

      await this.d.onActivity?.(`tool:${call.name}`);
      results.push(await this.d.tools.run(call, ctx));
    }
    return results;
  }

  /**
   * Apply a human's approval decision to a *resumed* run — the durable equivalent
   * of the in-process wake in {@link runTools}. The transcript ends with the
   * assistant turn that made the single gated call; here we resolve it and append
   * the tool result: on approve, run the gated tool (it needs this run's live
   * sandbox — the reason approvals can't be resolved at decide-time like a
   * clarification); on reject, inject the same refusal an in-process reject would.
   */
  private async applyPendingApproval(transcript: ChatMessage[], decision: { approved: boolean; reason?: string }): Promise<void> {
    const last = transcript[transcript.length - 1];
    const call = last?.role === 'assistant' ? last.toolCalls?.[0] : undefined;
    if (!call) return; // defensive: caller guarantees a single gated call

    if (decision.approved) {
      const result = await this.d.tools.run(call, { sandbox: this.d.sandbox, signal: this.d.signal });
      await this.d.recorder.step({
        type: stepTypeForTool(call.name, call.arguments),
        title: `${call.name}${result.ok ? '' : ' (failed)'} (approved on resume)`,
        detail: firstLine(result.content, 200),
      });
      transcript.push({ role: 'tool', content: result.content, toolCallId: call.id, name: call.name });
    } else {
      await this.d.recorder.step({
        type: RunStepType.PLAN,
        title: 'Rejected (on resume)',
        ...(decision.reason ? { detail: firstLine(decision.reason, 200) } : {}),
      });
      transcript.push({ role: 'tool', content: rejectionResult(decision.reason), toolCallId: call.id, name: call.name });
    }
  }

  /**
   * Park the run on a human approval for a gated action. Records the request,
   * transitions AWAITING_INPUT, and awaits the decision via the injected
   * `approve` gate; on a decision, transitions back to RUNNING and returns it.
   * Returns `null` if the run was cancelled while waiting.
   */
  private async handleApproval(call: ModelToolCall): Promise<ApprovalDecision | null> {
    const summary = approvalSummary(call);
    await this.d.recorder.step({ type: RunStepType.REVIEW_REQUEST, title: `Approval requested: ${call.name}`, detail: firstLine(summary, 200) });
    await this.d.recorder.transition(RunStatus.AWAITING_INPUT, { summary: `Approval requested — ${firstLine(summary, 160)}` });

    await this.snapshotSandbox(); // preserve working-tree edits across a possible restart while parked
    const decision = await this.d.approve!({ action: call.name, summary, detail: call.arguments }, this.d.signal);
    if (decision === null) return null; // cancelled while waiting

    await this.d.recorder.step({
      type: RunStepType.PLAN,
      title: decision.approved ? 'Approved' : 'Rejected',
      ...(decision.reason ? { detail: firstLine(decision.reason, 200) } : {}),
    });
    await this.d.recorder.transition(RunStatus.RUNNING);
    return decision;
  }

  private async recordToolResults(calls: readonly ModelToolCall[], results: ToolResult[]): Promise<void> {
    // The audit log is bounded for the same reason the executions are: a flood
    // of refusals is still a flood of writes, and 5,000 identical "blocked"
    // rows bury the run's real history rather than documenting it.
    const detailed = Math.min(results.length, MAX_TOOL_CALLS_PER_TURN);
    if (results.length > detailed) {
      await this.d.recorder.step({
        type: RunStepType.TOOL_CALL,
        title: `Refused ${results.length - detailed} excess tool call(s) in one turn`,
        detail: `The model requested ${results.length} tool calls in a single turn; the first ${detailed} ran and the remainder were refused. One turn is not allowed to become unbounded work.`,
      });
    }
    for (let i = 0; i < detailed; i++) {
      const call = calls[i];
      const r = results[i];
      // A policy-denied call gets an unmistakable trace label, not "x (failed)".
      const blocked = !r.ok && r.content.startsWith(POLICY_BLOCK_PREFIX);
      // Delegation ledger: each sub-agent leaves a self-describing trace entry
      // — what was delegated and what came back — so the multi-agent shape of
      // the run is legible without opening the raw transcript.
      const delegated = !blocked && call.name === DELEGATE_TOOL;
      await this.d.recorder.step({
        type: stepTypeForTool(call.name, call.arguments),
        title: blocked
          ? `Blocked by policy: ${call.name}`
          : delegated
            ? `Sub-agent${r.ok ? '' : ' (failed)'}: ${firstLine(parseDelegateObjective(call.arguments), 90)}`
            : `${call.name}${r.ok ? '' : ' (failed)'}`,
        detail: firstLine(r.content, 200),
        tool: call.name,
        ok: r.ok,
        durationMs: Math.round(r.durationMs),
      });
    }
  }

  private aborted(): boolean {
    return this.d.signal?.aborted ?? false;
  }

  /**
   * Write through the loop's current state to the durable transcript sink, if one
   * is wired. Best-effort: a failed persist is swallowed so transcript durability
   * never fails the run itself.
   */
  private async persist(messages: readonly ChatMessage[], turns: number, revisions: number, usage: RunUsage): Promise<void> {
    if (!this.d.snapshot) return;
    try {
      await this.d.snapshot({ messages, turns, revisions, usage });
    } catch {
      // durability is a bonus, not a run-correctness precondition — swallow.
    }
  }

  /**
   * Persist the sandbox's uncommitted working-tree state at a park point, so a
   * restart while parked doesn't lose the agent's in-progress edits. Best-effort
   * and optional (a non-git sandbox has no `snapshot`) — never fails the run.
   */
  private async snapshotSandbox(): Promise<void> {
    try {
      await this.d.sandbox.snapshot?.();
    } catch {
      // best-effort — a snapshot failure must not break the park.
    }
  }

  private async finishAwaitingReview(
    turns: number,
    usage: RunUsage,
    summary: string,
    transcript?: readonly ChatMessage[],
    finished = false,
  ): Promise<LoopOutcome> {
    try {
      await this.d.beforeReview?.(summary, !finished);
    } catch (err) {
      return this.finishFailed(turns, usage, err);
    }
    await this.d.recorder.step({ type: RunStepType.REVIEW_REQUEST, title: 'Request review', detail: firstLine(summary, 200) });
    await this.d.recorder.usage(usage);
    // Handoff packet: synthesise the reviewer's brief from the final answer +
    // transcript. Best-effort and BEFORE the transition so the drawer that opens
    // on AWAITING_REVIEW already has it; a failure is swallowed by the dep.
    if (this.d.handoff && transcript) {
      await this.d.handoff(summary, transcript).catch(() => undefined);
    }
    await this.d.recorder.transition(RunStatus.AWAITING_REVIEW, { summary });
    return { status: RunStatus.AWAITING_REVIEW, turns, tokensUsed: usage.totalTokens, ...(usage.cachedInputTokens ? { cachedTokens: usage.cachedInputTokens } : {}), summary };
  }

  private async finishFailed(turns: number, usage: RunUsage, error: unknown): Promise<LoopOutcome> {
    const message = error instanceof Error ? error.message : String(error);
    await this.d.recorder.usage(usage);
    await this.d.recorder.transition(RunStatus.FAILED, { error: message });
    return { status: RunStatus.FAILED, turns, tokensUsed: usage.totalTokens, ...(usage.cachedInputTokens ? { cachedTokens: usage.cachedInputTokens } : {}), summary: message };
  }

  private async finishCancelled(turns: number, usage: RunUsage): Promise<LoopOutcome> {
    // Not ours to end: the caller requeues the run, or another server owns it.
    const stopReason = this.d.stopReason?.();
    if (stopReason) return this.finishFailed(turns, usage, stopReason);
    if (this.d.interrupted?.()) return { status: RunStatus.RUNNING, turns, tokensUsed: usage.totalTokens, ...(usage.cachedInputTokens ? { cachedTokens: usage.cachedInputTokens } : {}) };
    await this.d.recorder.usage(usage);
    await this.d.recorder.transition(RunStatus.CANCELLED, { summary: 'Run cancelled.' });
    return { status: RunStatus.CANCELLED, turns, tokensUsed: usage.totalTokens, ...(usage.cachedInputTokens ? { cachedTokens: usage.cachedInputTokens } : {}) };
  }
}

/** Did the agent write a file after the last time anyone spoke to it, this message aside? */
function wroteSinceAsked(transcript: readonly ChatMessage[]): boolean {
  for (let i = transcript.length - 2; i >= 0 && transcript[i].role !== 'user'; i--) {
    if (transcript[i].toolCalls?.some((c) => WRITE_TOOLS.has(c.name))) return true;
  }
  return false;
}

/** Turn a reply of the shape FILE_SCHEMA into the tool call it stands for. Anything else is left as it is. */
function asFileWrite(response: ModelResponse, turn: number): ModelResponse {
  if (response.finishReason === 'length') return response;
  try {
    const { path, content } = JSON.parse(response.content) as { path?: unknown; content?: unknown };
    if (typeof path !== 'string' || !path.trim() || typeof content !== 'string' || !content.trim()) return response;
    return { ...response, content: '', finishReason: 'tool_calls', toolCalls: [{ id: `file_${turn}`, name: 'write_file', arguments: JSON.stringify({ path, content }) }] };
  } catch {
    return response;
  }
}
