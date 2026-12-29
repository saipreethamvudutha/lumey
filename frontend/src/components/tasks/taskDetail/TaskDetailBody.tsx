import { Calendar, AlertTriangle, ListChecks, ListTodo, AlertCircle, GitFork, Eye, EyeOff, Diamond } from 'lucide-react';
import { Can } from '@/components/auth/Can';
import { Field, Input, Select } from '@/components/ui';
import { RichTextEditor } from '@/components/editor/RichTextEditor';
import { MarkdownView } from '@/components/editor/MarkdownView';
import { cn } from '@/lib/cn';
import { formatDate, formatRelative, isOverdue, toDateInputValue } from '@/lib/formatters';
import type { ChecklistItem } from '@/api/tasks';
import {
  TASK_STATUS_ORDER,
  TASK_STATUS_LABELS,
  PRIORITY_LABELS,
  PRIORITY_COLORS,
} from '@/lib/constants';
import { TaskComments } from '../TaskComments';
import { ChecklistList } from '../ChecklistList';
import { ReviewSection } from '../ReviewSection';
import { LinkedIssuesSection } from '../LinkedIssuesSection';
import { LinkedPRsSection } from '../LinkedPRsSection';
import { TaskFollowSection } from '../TaskFollowSection';
import { TaskCustomFieldsSection } from '@/components/customFields/TaskCustomFieldsSection';
import { CardHistory } from '@/components/oversight/CardHistory';
import { AutonomyHistory } from './AutonomyHistory';
import { PRIORITIES, AUTONOMY_ORDER, AUTONOMY_LABELS, AUTONOMY_HINTS, type SprintOption } from './constants';

interface TaskDetailBodyProps {
  task: any;
  taskId: string;
  projectId: string;
  members: any[] | undefined;
  currentUserId: string | null;
  milestones: any[] | undefined;
  sprints: any[] | undefined;
  skills: any[] | undefined;
  activeSkill: any | undefined;
  updateSubtasks: { isPending: boolean };
  updateAC: { isPending: boolean };
  canEditTask: boolean;
  statusError: string | null;
  conflictError: string | null;
  setConflictError: (v: string | null) => void;
  siblings?: string[];
  onNavigate?: (newTaskId: string) => void;
  onSpawn: () => void;
  handleStatusChange: (newStatus: string) => void;
  handleUpdate: (data: Record<string, any>) => void;
  handleUpdateSubtasks: (items: ChecklistItem[]) => void;
  handleUpdateAC: (items: ChecklistItem[]) => void;
}

/**
 * The scrolling body of the task-detail slide-over — the full stack of
 * metadata fields, checklists, linked-work sections and comments. Purely
 * presentational: every piece of state and every mutation is handed in.
 */
export function TaskDetailBody({
  task,
  taskId,
  projectId,
  members,
  currentUserId,
  milestones,
  sprints,
  skills,
  activeSkill,
  updateSubtasks,
  updateAC,
  canEditTask,
  statusError,
  conflictError,
  setConflictError,
  siblings,
  onNavigate,
  onSpawn,
  handleStatusChange,
  handleUpdate,
  handleUpdateSubtasks,
  handleUpdateAC,
}: TaskDetailBodyProps) {
  return (
    <div className="p-6 space-y-6">
      {/* Optimistic-locking 409 banner (backend PR #128). Sits
          above everything else so the user can't miss it after
          a save that lost the race against someone else's edit.
          The "refresh" CTA invalidates the cached task — it'll
          re-fetch with the freshest `updatedAt` so the next
          save lands cleanly. */}
      {conflictError && (
        <div
          role="alert"
          className={cn(
            'flex items-start gap-3 px-3 py-2.5 rounded-lg border',
            'bg-amber-50 border-amber-200 text-amber-900',
            'dark:bg-amber-500/10 dark:border-amber-500/30 dark:text-amber-200',
          )}
        >
          <AlertTriangle size={16} className="mt-0.5 shrink-0" />
          <div className="flex-1 min-w-0 text-[12px] leading-snug">
            <p className="font-semibold">Edit conflict</p>
            <p className="mt-0.5">{conflictError}</p>
          </div>
          <button
            onClick={() => {
              setConflictError(null);
              // Soft refresh: the parent's `useTask(taskId)`
              // query is keyed on ['task', taskId] — let the
              // user pull-to-refresh by clicking. The hook
              // already has staleTime semantics from the
              // surrounding TanQuery setup.
              window.location.reload();
            }}
            className={cn(
              'text-[11px] font-semibold px-2 py-1 rounded',
              'bg-amber-500 text-white hover:bg-amber-600',
            )}
          >
            Refresh
          </button>
        </div>
      )}

      {/* Title */}
      <div>
        <Can permissions={['task.edit_any', 'task.edit_own']} fallback={
          <h2 className="text-xl font-semibold tracking-tight text-content">{task.title}</h2>
        }>
          <input
            type="text"
            defaultValue={task.title}
            onBlur={(e) => {
              const val = e.target.value.trim();
              if (val && val !== task.title) handleUpdate({ title: val });
            }}
            className={cn(
              'text-xl font-semibold tracking-tight w-full rounded p-0 -ml-1 pl-1',
              'bg-transparent border-0 outline-none',
              'text-content',
              'focus:ring-2 focus:ring-brand-500/40',
            )}
            style={{ boxShadow: 'none' }}
          />
        </Can>
        <p className="text-[12px] text-content-muted mt-1.5">
          {(() => {
            // Mirror UnifiedTaskCard:92 — show the human-readable key so
            // the panel header matches what the user sees on the card.
            const slug = task.project?.slug || '';
            const num = (task as any).taskNumber;
            const key = num > 0 && slug ? `${slug.toUpperCase()}-${num}` : null;
            return (
              <>
                {key && (
                  <>
                    <span className="font-mono text-content-secondary">{key}</span>
                    <span> · </span>
                  </>
                )}
                {task.project?.name} · Created {formatDate(task.createdAt)}
              </>
            );
          })()}
        </p>
      </div>

      {/* Status & Priority */}
      <div className="grid grid-cols-2 gap-4">
        <Field label="Status">
          <Can permission="task.move_status" fallback={
            <div className="px-3 py-2 bg-brand-50 dark:bg-brand-500/15 text-brand-700 dark:text-brand-300 text-sm font-medium rounded-lg">
              {TASK_STATUS_LABELS[task.status as keyof typeof TASK_STATUS_LABELS]}
            </div>
          }>
            <Select value={task.status} onChange={(e) => handleStatusChange(e.target.value)}>
              {TASK_STATUS_ORDER.map((s) => (
                <option key={s} value={s}>{TASK_STATUS_LABELS[s]}</option>
              ))}
            </Select>
          </Can>
          {statusError && (
            <div role="alert" className="mt-1.5 flex items-start gap-1.5 text-[11px] text-rose-600 dark:text-rose-400">
              <AlertCircle size={12} className="mt-0.5 shrink-0" />
              <span>{statusError}</span>
            </div>
          )}
        </Field>
        <Field label="Priority">
          <Can permissions={['task.edit_any', 'task.edit_own']} fallback={
            <div className="px-3 py-2 text-sm font-medium rounded-lg"
              style={{ backgroundColor: (PRIORITY_COLORS[task.priority as keyof typeof PRIORITY_COLORS] || '#6b7280') + '15', color: PRIORITY_COLORS[task.priority as keyof typeof PRIORITY_COLORS] }}>
              {PRIORITY_LABELS[task.priority as keyof typeof PRIORITY_LABELS]}
            </div>
          }>
            <Select value={task.priority} onChange={(e) => handleUpdate({ priority: e.target.value })}>
              {PRIORITIES.map((p) => (
                <option key={p} value={p}>{PRIORITY_LABELS[p as keyof typeof PRIORITY_LABELS]}</option>
              ))}
            </Select>
          </Can>
        </Field>
      </div>

      {/* Agent autonomy — how much an agent may do on this task without a
          human. Enforced in the runtime (not just here): SUGGEST is
          read-only, DRAFT can edit/test but not commit or open a PR,
          Approve holds outward actions for an OK, Execute is unattended.
          A change applies to the NEXT run; a run already in flight keeps
          the mode it started with. */}
      <Field label="Agent autonomy" hint={AUTONOMY_HINTS[task.autonomyMode] ?? undefined}>
        <Can permissions={['task.edit_any', 'task.edit_own']} fallback={
          <div className="px-3 py-2 text-sm font-medium rounded-lg bg-surface-muted text-content-secondary">
            {AUTONOMY_LABELS[task.autonomyMode] ?? task.autonomyMode}
          </div>
        }>
          <Select value={task.autonomyMode} onChange={(e) => handleUpdate({ autonomyMode: e.target.value })}>
            {AUTONOMY_ORDER.map((m) => (
              <option key={m} value={m}>{AUTONOMY_LABELS[m]}</option>
            ))}
          </Select>
        </Can>
        <AutonomyHistory taskId={taskId} />
      </Field>

      {/* Review workflow — handles idle ("Request review" CTA),
          active-review ("waiting on X" + Approve / Request-changes
          buttons for the reviewer), and the locked Done state.
          Sits above Assignee/Due Date because the review state is
          the most actionable thing on the page when present. */}
      <ReviewSection task={task} members={members ?? []} />

      <CardHistory taskId={taskId} />

      {/* Bug spin-off (PR C feature #7). Only surfaces on bugs —
          the right semantic is "this bug has been triaged, here
          are the concrete fix/test/docs tasks". The child task
          inherits productId + clientVisible from this parent. */}
      {task.taskType === 'BUG' && task.status !== 'DONE' && (
        <div className={cn(
          'rounded-xl border border-dashed p-3 flex items-center justify-between gap-3',
          'border-rose-200 dark:border-rose-500/30',
          'bg-rose-50/30 dark:bg-rose-500/[0.05]',
        )}>
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-7 h-7 rounded-lg bg-rose-100 dark:bg-rose-500/20 flex items-center justify-center shrink-0">
              <GitFork size={13} className="text-rose-700 dark:text-rose-300" />
            </div>
            <div className="min-w-0">
              <p className="text-[12.5px] font-medium text-content">
                Spin off a task
              </p>
              <p className="text-[11px] text-content-secondary">
                Triaged this bug? Create a linked fix / test / docs task.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onSpawn}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md text-[12px] font-medium bg-rose-600 hover:bg-rose-700 text-white shadow-soft transition-colors shrink-0"
          >
            <GitFork size={12} /> Spawn
          </button>
        </div>
      )}

      {/* Assignee & Due Date */}
      <div className="grid grid-cols-2 gap-4">
        <Field label="Assignee">
          <Can permissions={['task.edit_any', 'task.edit_own']} fallback={
            <div className={cn(
              'flex items-center gap-2 px-3 h-10 rounded-lg',
              'border border-line bg-surface-raised',
            )}>
              {task.assignee ? (
                <>
                  <div className="w-5 h-5 rounded-full bg-gradient-to-br from-brand-400 to-brand-600 flex items-center justify-center text-[10px] font-semibold text-white">
                    {task.assignee.name.charAt(0).toUpperCase()}
                  </div>
                  <span className="text-sm text-content">{task.assignee.name}</span>
                </>
              ) : (
                <span className="text-sm text-content-muted">Unassigned</span>
              )}
            </div>
          }>
            <Select
              value={task.assigneeId || ''}
              onChange={(e) => handleUpdate({ assigneeId: e.target.value || null })}
            >
              <option value="">Unassigned</option>
              {members?.map((m: any) => (
                <option key={m.userId} value={m.userId}>{m.user.name}</option>
              ))}
            </Select>
          </Can>
        </Field>
        <Field label="Due Date">
          <Can permissions={['task.edit_any', 'task.edit_own']} fallback={
            <div className={cn(
              'flex items-center gap-2 px-3 h-10 rounded-lg text-sm',
              'border border-line bg-surface-raised',
            )}>
              <Calendar size={14} className="text-content-muted" />
              <span className={cn(
                task.dueDate && isOverdue(task.dueDate) && task.status !== 'DONE'
                  ? 'text-rose-600 dark:text-rose-400 font-medium'
                  : 'text-content',
              )}>
                {task.dueDate ? formatDate(task.dueDate) : 'No due date'}
              </span>
            </div>
          }>
            <Input
              type="date"
              value={toDateInputValue(task.dueDate)}
              onChange={(e) => handleUpdate({ dueDate: e.target.value || null })}
              className={cn(
                task.dueDate && isOverdue(task.dueDate) && task.status !== 'DONE'
                  ? 'text-rose-600 dark:text-rose-400 font-medium'
                  : '',
              )}
            />
          </Can>
        </Field>
      </div>

      {/* Driver — dual ownership: the human ACCOUNTABLE for this task,
          distinct from the executor (Assignee, which may be an agent).
          Lets a person own the outcome while an agent does the work. */}
      <Field label="Driver (accountable)" hint="The human who owns the outcome — even when an agent executes the work.">
        <Can permissions={['task.edit_any', 'task.edit_own']} fallback={
          <div className="flex items-center gap-2 px-3 h-10 rounded-lg border border-line bg-surface-raised">
            {task.driver ? (
              <>
                <div className="w-5 h-5 rounded-full bg-gradient-to-br from-amber-400 to-amber-600 flex items-center justify-center text-[10px] font-semibold text-white">
                  {task.driver.name.charAt(0).toUpperCase()}
                </div>
                <span className="text-sm text-content">{task.driver.name}</span>
              </>
            ) : (
              <span className="text-sm text-content-muted">No driver</span>
            )}
          </div>
        }>
          <Select
            value={task.driverId || ''}
            onChange={(e) => handleUpdate({ driverId: e.target.value || null })}
          >
            <option value="">No driver</option>
            {members?.map((m: any) => (
              <option key={m.userId} value={m.userId}>{m.user.name}</option>
            ))}
          </Select>
        </Can>
      </Field>

      {/* Agent skill — route this task to a crew skill (persona + tool
          subset + model). Shapes HOW an agent works it. Only shown when
          the org has skills defined. */}
      {skills && skills.length > 0 && (
        <Field label="Agent skill" hint={activeSkill?.description ?? 'Route this task to a specialist crew skill.'}>
          <Can permissions={['task.edit_any', 'task.edit_own']} fallback={
            <div className="px-3 py-2 text-sm font-medium rounded-lg bg-surface-muted text-content-secondary">
              {activeSkill?.name ?? 'Default agent'}
            </div>
          }>
            <Select value={task.skillId || ''} onChange={(e) => handleUpdate({ skillId: e.target.value || null })}>
              <option value="">Default agent (no skill)</option>
              {skills.filter((s) => s.enabled || s.id === task.skillId).map((s) => (
                <option key={s.id} value={s.id}>{s.name}{s.enabled ? '' : ' (disabled)'}</option>
              ))}
            </Select>
          </Can>
        </Field>
      )}

      {/* Sprint — assign this task to a sprint or send it to the
          backlog. Mirrors the full-page TaskDetailPage control so
          re-sprinting no longer means leaving the board's quick-edit
          panel. Gated to task editors (edit_any OR edit_own — same as
          the PUT /tasks/:id backend gate); everyone else sees the
          current sprint name read-only, matching the full-page view. */}
      <Field label="Sprint">
        <Can permissions={['task.edit_any', 'task.edit_own']} fallback={
          <div className={cn(
            'flex items-center gap-2 px-3 h-10 rounded-lg text-sm',
            'border border-line bg-surface-raised',
          )}>
            <span className="text-content truncate">
              {task.sprint?.name || 'Backlog'}
            </span>
          </div>
        }>
          <Select
            value={task.sprintId || ''}
            onChange={(e) => handleUpdate({ sprintId: e.target.value || null })}
          >
            <option value="">Backlog (no sprint)</option>
            {/* Hide COMPLETED sprints from the options, but keep the
                task's current sprint listed even if it's completed —
                otherwise the control would silently misrepresent the
                live value. */}
            {sprints
              ?.filter((s: SprintOption) => s.status !== 'COMPLETED' || s.id === task.sprintId)
              .map((s: SprintOption) => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
          </Select>
        </Can>
      </Field>

      {/* Milestone scoping — roll this task up under a project
          milestone so it counts toward the milestone's progress
          bar. Gated to task.edit_any: engineers editing their own
          work shouldn't be deciding milestone alignment (that's a
          PM-level call). Clients never see this control because
          they don't have task.edit_any. Empty when no milestones
          exist yet on the project. */}
      <Can permission="task.edit_any">
        {(milestones?.length ?? 0) > 0 && (
          <Field label="Milestone">
            <Select
              value={(task as any).milestoneId || ''}
              onChange={(e) => handleUpdate({ milestoneId: e.target.value || null })}
            >
              <option value="">No milestone</option>
              {milestones?.map((m: any) => (
                <option key={m.id} value={m.id}>
                  {m.title}{m.date ? ` · ${formatDate(m.date)}` : ''}
                </option>
              ))}
            </Select>
          </Field>
        )}
      </Can>

      {/* Read-only milestone display for roles WITHOUT edit_any
          (engineers viewing tasks they own, clients viewing their
          visible tasks). Shown only when the task is actually
          linked to a milestone — no point rendering an empty row. */}
      {(task as any).milestoneId && (
        <Can permission="task.edit_any" fallback={
          <Field label="Milestone">
            <div className={cn(
              'flex items-center gap-2 px-3 h-10 rounded-lg text-sm',
              'border border-line bg-surface-raised',
            )}>
              <Diamond size={12} className="text-content-muted shrink-0" fill="currentColor" />
              <span className="text-content truncate">
                {milestones?.find((m: any) => m.id === (task as any).milestoneId)?.title ?? 'Linked to milestone'}
              </span>
            </div>
          </Field>
        }>
          {null}
        </Can>
      )}

      {/* Description — rich-text via TipTap. Saves on blur. Existing
          plain-text descriptions render as-is (text nodes are valid HTML). */}
      <Field label="Description">
        <Can
          permissions={['task.edit_any', 'task.edit_own']}
          fallback={<MarkdownView content={task.description || ''} />}
        >
          <RichTextEditor
            value={task.description || ''}
            onChange={(html) => {
              if (html !== (task.description || '')) handleUpdate({ description: html });
            }}
            projectId={projectId}
            placeholder="Add a description… type / for commands or @ to mention."
          />
        </Can>
      </Field>

      {/* Visible to client — gated by task.edit_any (only roles that can
          edit any task should be flipping visibility, not engineers
          editing their own). Clients shouldn't see this control at
          all — they don't have task.edit_any and the Can wrapper
          short-circuits. Mirrors the same affordance from
          CreateTaskPage but exposes it post-creation as well — fixes
          the gap where a task created without the box ticked had no
          way to become client-visible after the fact. */}
      <Can permission="task.edit_any">
        <div className={cn(
          'rounded-lg p-4',
          task.clientVisible
            ? 'bg-emerald-50 border border-emerald-200 dark:bg-emerald-500/[0.06] dark:border-emerald-500/30'
            : 'bg-surface-muted border border-line dark:bg-surface dark:border-line',
        )}>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={!!task.clientVisible}
              onChange={(e) => handleUpdate({ clientVisible: e.target.checked })}
              className="w-4 h-4 rounded text-emerald-500 accent-emerald-500"
            />
            <span className={cn(
              'text-sm font-medium inline-flex items-center gap-1.5',
              task.clientVisible ? 'text-emerald-700 dark:text-emerald-300' : 'text-content-secondary',
            )}>
              {task.clientVisible ? <Eye size={14} /> : <EyeOff size={14} />}
              Visible to client
            </span>
          </label>
          <p className={cn(
            'text-[11.5px] mt-1.5 ml-6',
            task.clientVisible ? 'text-emerald-600/80 dark:text-emerald-400/80' : 'text-content-secondary',
          )}>
            {task.clientVisible
              ? 'This task shows up on the client status page and counts toward client-facing metrics.'
              : 'Internal only. The client never sees this task.'}
          </p>
        </div>
      </Can>

      {/* Blocked */}
      <Can permission="task.mark_blocked">
        <div className={cn(
          'rounded-lg p-4',
          task.isBlocked
            ? 'bg-rose-50 border border-rose-200 dark:bg-rose-500/[0.06] dark:border-rose-500/30'
            : 'bg-surface-muted border border-line dark:bg-surface dark:border-line',
        )}>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={task.isBlocked}
              onChange={(e) => handleUpdate({
                isBlocked: e.target.checked,
                blockerNote: e.target.checked ? task.blockerNote || '' : null,
              })}
              className="w-4 h-4 rounded text-rose-500 accent-rose-500"
            />
            <span className={cn(
              'text-sm font-medium inline-flex items-center gap-1',
              task.isBlocked ? 'text-rose-700 dark:text-rose-300' : 'text-content-secondary',
            )}>
              <AlertTriangle size={14} />
              Blocked
            </span>
          </label>
          {task.isBlocked && (
            <input
              type="text"
              defaultValue={task.blockerNote || ''}
              onBlur={(e) => handleUpdate({ blockerNote: e.target.value })}
              placeholder="What's blocking this task?"
              className={cn(
                'mt-2.5 w-full text-sm rounded-md px-3 h-9',
                'bg-surface border border-rose-200 text-rose-700 placeholder:text-rose-300',
                'dark:bg-surface-raised dark:border-rose-500/30 dark:text-rose-300 dark:placeholder:text-rose-500/40',
                'focus:outline-none focus:border-rose-500 dark:focus:border-rose-400',
              )}
            />
          )}
        </div>
      </Can>

      {/* Labels */}
      {task.labels?.length > 0 && (
        <div>
          <label className="text-[10px] font-semibold uppercase tracking-[0.08em] text-content-secondary block mb-2">Labels</label>
          <div className="flex gap-1.5 flex-wrap">
            {task.labels.map((label: string) => (
              <span key={label} className="bg-brand-50 dark:bg-brand-500/15 text-brand-700 dark:text-brand-300 text-[11px] px-2 py-0.5 rounded-full">{label}</span>
            ))}
          </div>
        </div>
      )}

      {/* Acceptance Criteria — gates Done */}
      {(canEditTask || (task.acceptanceCriteria?.length ?? 0) > 0) && (
        <div>
          <div className="flex items-center justify-between mb-2">
            <label className="text-[10px] font-semibold uppercase tracking-[0.08em] text-content-secondary flex items-center gap-1.5">
              <ListChecks size={11} />
              Acceptance Criteria
            </label>
            {(task.acceptanceCriteria?.length ?? 0) > 0 && task.status !== 'DONE' && (
              <span className="text-[10px] text-content-muted">
                Required to mark Done
              </span>
            )}
          </div>
          <ChecklistList
            identityKey={`ac-${taskId}`}
            items={(task.acceptanceCriteria ?? []) as ChecklistItem[]}
            canEdit={canEditTask}
            isPending={updateAC.isPending}
            onChange={handleUpdateAC}
            addPlaceholder="Add a criterion (e.g. Given X, When Y, Then Z)"
            tone="success"
          />
        </div>
      )}

      {/* Subtasks */}
      {(canEditTask || (task.subtasks?.length ?? 0) > 0) && (
        <div>
          <label className="text-[10px] font-semibold uppercase tracking-[0.08em] text-content-secondary block mb-2 flex items-center gap-1.5">
            <ListTodo size={11} />
            Subtasks
          </label>
          <ChecklistList
            identityKey={`sub-${taskId}`}
            items={(task.subtasks ?? []) as ChecklistItem[]}
            canEdit={canEditTask}
            isPending={updateSubtasks.isPending}
            onChange={handleUpdateSubtasks}
            addPlaceholder="Add a subtask"
            tone="brand"
          />
        </div>
      )}

      {/* Per-product custom fields — schema-flexible domain data
          (Aurora CVE/CVSS, DriveShare KYC, DayPlanner Tithi, …). */}
      <TaskCustomFieldsSection
        taskId={taskId}
        projectId={projectId}
        values={(task.customFields ?? {}) as Record<string, any>}
        canEdit={canEditTask}
      />

      {/* Linked Issues */}
      <LinkedIssuesSection
        taskId={taskId}
        projectId={projectId}
        taskHref={(otherId) => `/projects/${projectId}/tasks/${otherId}`}
        onLinkedTaskClick={onNavigate}
      />

      {/* Linked PRs (GitHub) */}
      <LinkedPRsSection taskId={taskId} />

      {/* Follow + nudge (CC feature 2026-05-20, backend PR #130).
          Sits just above comments because following a task is
          conceptually about "do I want to be in the conversation
          on this task?" — adjacent to the comments themselves. */}
      {currentUserId && (
        <TaskFollowSection
          taskId={taskId}
          currentUserId={currentUserId}
          assigneeId={task.assigneeId ?? null}
        />
      )}

      {/* Comments */}
      <div className="border-t border-line pt-6">
        <TaskComments taskId={taskId} projectId={projectId} members={members || []} />
      </div>

      {/* Timestamps + nav hint */}
      <div className="flex items-center justify-between text-[11px] text-content-muted pt-2 border-t border-line">
        <span>Created {formatRelative(task.createdAt)} · Updated {formatRelative(task.updatedAt)}</span>
        {siblings && siblings.length > 1 && onNavigate && (
          <span className="hidden sm:inline-flex items-center gap-1.5">
            <kbd className="px-1.5 py-0.5 rounded bg-surface-muted text-content font-mono text-[10px] border border-line">J</kbd>
            <kbd className="px-1.5 py-0.5 rounded bg-surface-muted text-content font-mono text-[10px] border border-line">K</kbd>
            next/prev
          </span>
        )}
      </div>
    </div>
  );
}
