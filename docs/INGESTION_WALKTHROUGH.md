# Plan Ingestion — Walkthrough

A hands-on companion to [`INGESTION_SPEC.md`](INGESTION_SPEC.md) (the grammar
reference). This shows the **actual flow** an operator follows to turn a plan
into Epics → Sprints → **Milestones** → Tasks, for both the markdown and CSV
paths, with screenshots from a live run.

> Every step below was captured against the running app (frontend `:5180`,
> backend `:3000`) using the seeded demo project **BountiPOS**. The counts in
> the screenshots are the real values returned by the parser + committer.

**Where to find the screen:** open any project → **Ingest plan**
(`/projects/:id/ingest`). Parsing only previews the structure; **nothing is
written to the database until you click Import** on the preview step. Re-imports
are idempotent (deduped by title + parent), so running the same plan twice
creates zero new rows.

---

## 1. Milestones from a markdown plan

Milestones are project-level **dated markers** that tasks roll up to (e.g.
"Public Beta", "GA") — distinct from a sprint (a time-boxed task container). A
plan declares them once and links tasks to them:

```markdown
## Milestone: Closed beta open (2026-07-26)
> 50 invited users on the real backend.

## Milestone: Public GA (2026-08-23)
> App live in both stores; marketing site up.

## Epic: Closed beta
### Sprint: Beta sprint 1 (2026-07-26 → 2026-08-08)
#### Task: Invite-code redemption flow
**Priority:** P0
**Milestone:** Closed beta open
```

**Steps**

1. On the **Source** step, click the **Mobile app launch (alpha → GA)** starter
   template (it ships with the two milestones above) — or paste/upload your own
   `.md`.
2. Click **Parse plan →**. No DB writes yet.
3. The **Preview** shows a five-stat strip — **Epics · Milestones · Sprints ·
   Tasks · Story points** — and a dedicated **Milestones** section listing each
   marker with its date and description.

![Milestone preview: five-stat strip with Milestones=2, and the Milestones section listing "Closed beta open" (2026-07-26) and "Public GA" (2026-08-23)](screenshots/ingest-01-milestone-preview.png)

4. Every task that rolls up to a milestone shows a flag chip inline, so you can
   see the linkage before committing.

![A task carrying its milestone: "Invite-code redemption flow · 5pt · 3 AC · ⚑ Closed beta open"](screenshots/ingest-02-milestone-task-chip.png)

**Resolution rules.** A task's `**Milestone:**` reference resolves by title
(case-insensitive) against milestones declared **in this plan** *and* milestones
that **already exist** in the project. An unresolved reference doesn't fail the
import — the task is left unmilestoned and a warning appears in the preview.

---

## 2. Importing a CSV (spreadsheet)

For plans that live in a spreadsheet, upload a `.csv` (or pick the **CSV
(spreadsheet)** starter template). One **task per row**; Epic / Sprint /
Milestone are named in columns and accumulated across rows (a sprint named on
five rows is one sprint with five tasks). Only a `Title` column is required.

```csv
Epic,Sprint,Sprint Start,Sprint End,Milestone,Milestone Date,Title,Type,Priority,Points,Assignee,Due,Labels,Acceptance Criteria
Backend,Sprint 1,2026-07-12,2026-07-25,,,Define the data model,CHORE,P1,3,,,schema,"Schema reviewed; Migration drafted"
Backend,Sprint 2,2026-07-26,2026-08-08,Public Beta,2026-08-09,List + detail UI,FEATURE,P0,5,,,ui,"Empty state; Pagination handles 1000+"
```

**Steps**

1. On the **Source** step, upload a `.csv` file or click the **CSV
   (spreadsheet)** template. The importer switches to **CSV mode** — a blue hint
   lists the recognised columns, the editor label reads **CSV rows**, and the
   action button becomes **Parse CSV →**.

![CSV source panel: the "CSV mode" hint listing recognised columns, the "CSV rows" editor, and the "Parse CSV →" button](screenshots/ingest-03-csv-source.png)

2. Click **Parse CSV →**. The rows are grouped into the **same** preview as the
   markdown path — epics, sprints, milestones, and per-task milestone chips.

![CSV preview: Epics=2, Milestones=1, Sprints=2, Tasks=5, with the Backend epic's sprints and the ⚑ Public Beta chip on a linked task](screenshots/ingest-04-csv-preview.png)

**Column synonyms** (case-insensitive): `Title`/`Task`/`Name`/`Story`;
`Sprint Start`/`Start`; `Milestone Date`/`MS Date`; `Points`/`Est`/`Size`
(accepts T-shirt sizes); `Labels`/`Tags`; `Acceptance Criteria`/`AC`. A sprint
named without a valid date range drops its task to the backlog with a warning
rather than failing the import. Standard RFC-4180 quoting applies (`"a,b"`,
escaped `""`).

---

## 3. Commit — what actually lands

Click **Import** on the preview. The commit runs in a single transaction under a
per-project advisory lock, and the **Done** step reports exactly what was created
vs. skipped (an existing item is skipped, not duplicated).

![Done report: "Plan imported." with Epics Created 3, Milestones Created 2, Sprints Created 3, Tasks Created 9](screenshots/ingest-05-done-report.png)

Milestones created this way land as normal project milestones (status
`UPCOMING`, client-visible — adjust on the Milestones page), and each task's
`milestoneId` is wired to the milestone it referenced. In the run captured
above, both milestones ("Closed beta open" → 2026-07-26, "Public GA" →
2026-08-23) were created and the task *Invite-code redemption flow* was linked to
*Closed beta open* — verified directly in the database.

**Permissions.** Committing requires `project.edit` **and** project membership —
the service re-checks membership as defense-in-depth, so a workspace admin who
isn't a member of the target project gets a `403` on commit even though they can
reach the screen.

---

## How these screenshots were captured

Frontend on `:5180` (the `lumey` preview target), backend on `:3000`; signed in
as a workspace admin who is a member of the demo project **BountiPOS**. Parser
changes are exercised through the real `POST /projects/:id/ingest/parse` and
`/ingest/commit` endpoints — the same path the product uses. The image files
live under [`screenshots/`](screenshots/); drop the captured PNGs there to render
this guide.
