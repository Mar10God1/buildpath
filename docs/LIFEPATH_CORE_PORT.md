# Port LifePath's core into BuildPath

Instructions for Claude Code, working in the BuildPath repo (`Mar10God1/buildpath`). Save this file as
`docs/LIFEPATH_CORE_PORT.md` in BuildPath and work through it one phase at a time, top to bottom.

Written Dec 1 2026 from a comparison of BuildPath `main` (Oct 24 2026, PR #24) and LifePath `main` (`f664ba8`,
Dec 1 2026). The full comparison is the "LifePath → BuildPath gap list" doc.

## The goal

BuildPath promises "less paperwork": it captures from the jobsite and does the paperwork. To deliver that it has to
act without asking, which is only safe if every automatic change can be seen, scored and undone. LifePath already
built that layer ("automate boldly, fix easily", product principle 11). This plan brings it into BuildPath, adapted to
jobs, then builds the capture, import and sharing features on top of it.

## The decision: copy now, share later

Copy LifePath's code into BuildPath. **Do not** make a shared package yet. Why:

- Half the logic is database code (`lifepath_private.confidence_decide`, `guard_locked_fields`, the merge and
  consolidate functions, RLS). It lives in two separate Supabase projects, which a TypeScript package can't share.
- LifePath's version is still changing. The 10-point scale reached staging on Nov 26 2026, and parts are still
  waiting for approval.
- LifePath scopes every row to one `user_id`. BuildPath scopes to a project and its roles. That difference is easier
  to get right with two working copies to compare.
- LifePath's AI help runs on OpenAI; BuildPath runs on Claude (`lib/ai/claude.ts`).

Copy it so a package is easy to pull out later:

1. Everything ported goes under **`lib/core/`**, one file per concern, never scattered through `app/` or `components/`.
2. Every core function takes an **owner scope** argument instead of a hard-coded `user_id` (see Phase 1).
3. Core database changes go in their own migrations, named `<timestamp>_core_<name>.sql`, so they could be applied to
   another Path app later.
4. Pure logic is copied unchanged where possible: the scale's rules, photo moments, fuzzy dates. Keep LifePath's
   comments and say where each file came from at the top: `// Ported from LifePath lib/<file> @ f664ba8`.

Revisit the package question when a third app (likely PurchasePath) needs these pieces. ConsultationPath is in this
repo and gets them for free from `lib/core/`.

## Ground rules

These sit on top of `CLAUDE.md`. Where they differ, `CLAUDE.md` wins on process and this file wins on what to build
and on approvals.

- **Run the whole plan without asking, except for paid services.** Martin has approved everything in this file as
  written: applying its migrations to the live database (this overrides `CLAUDE.md`'s "ask the owner before applying
  them" for migrations this plan creates), merging, deploying, and the defaults chosen below. Make the recommended
  call wherever a choice comes up, note it in the session report, and keep going.
- **The only stop: paid services** (`CLAUDE.md` cost guardrail). Never turn on or sign up for anything that costs
  money without Martin's yes. That includes a second Supabase project for staging, Stripe, Sentry, an email service
  and any paid lookup API. Each is marked **PAID: ask first** below. When you reach one, finish everything that
  doesn't depend on it, carry on with the later phases that don't need it, and ask in one message.
- **One phase = one or more short-lived branches**, each meeting `CLAUDE.md`'s definition of done: `tsc` and
  `next build` pass, migration applied before the code reaches `main`, merged, Vercel `READY`, branch deleted.
- **UI changes merge without waiting.** Include each change's Vercel preview URL and a one-line description in the
  session report so Martin can look afterwards.
- **Be careful with the live database without being asked to.** Test every migration on a local throwaway Postgres
  built from the baseline (and on staging, once it exists) before applying it to live. Never drop or rewrite existing
  data in place: add columns, backfill, then switch reads. Keep anything a migration would delete in an Undo table
  until the phase is done.
- **LifePath is reference only.** Read its code; never write to its repo, its database or its storage, and never copy
  any of its data. The LifePath repo is private: if it isn't attached to the session, ask Martin to attach
  `Mar10God1/lifepath` read-only, then `git clone --depth 1` it beside BuildPath. Pin to commit `f664ba8` so the plan
  matches what you read; note any newer LifePath changes you notice, but don't chase them.
- **Everything automatic must be undoable** from Phase 3 on. No new automatic writer ships without an automation-log
  entry and Undo steps.
- **AI calls go through `lib/ai/claude.ts`.** Where LifePath code calls OpenAI, rewrite the call for Claude with
  structured outputs.

## Owner scope

LifePath rows belong to a user. BuildPath rows belong to a project (most records) or an organization (companies and
people shared across jobs). Define this once in `lib/core/scope.ts` and use it everywhere:

```ts
export type OwnerScope =
  | { kind: "project"; projectId: string }
  | { kind: "organization"; organizationId: string };
```

In the database:

- Project-scoped core tables have `project_id uuid not null references projects(id) on delete cascade`.
  RLS: read with `private.can_project(project_id, 'view_project')`, write with
  `private.can_project(project_id, 'edit_timeline')`. Use a stricter capability where the data is sensitive
  (`view_costs` for anything with money, `manage_project` for locks and merges).
- Organization-scoped core tables have `organization_id` and use `public.is_org_member(organization_id)`.
- Every new table gets RLS on creation, built on `can_project`, as `CLAUDE.md` requires.
- Every row also records `created_by uuid references auth.users(id)` so the log can say who did what.

---

## Phase 0. Get the database into the repo

**Why first:** the code reads 14 tables that no file in the repo creates (`field_submissions`, `ingestion_jobs`,
`extraction_candidates`, `project_requirements`, `project_field_invites`, `project_module_preferences`,
`project_user_preferences`, `vendor_documents`, `vendor_invites`, `vendor_profiles`, `vendor_project_assignments`,
`vendor_requirement_templates`, `vendor_requirements`, `vendor_responses`). Until they're in the repo the database
can't be rebuilt, copied to staging or tested.

**Copy from LifePath:** `supabase/README.md` (the process), `tests/migrations-layout.test.cjs`,
`tests/baseline.integration.mjs`, `tests/db/build-local.sh`, `docs/database-workflow.md`.

Steps:

1. Read the live schema (Supabase MCP, read-only queries against the catalog, or `supabase db dump` if the CLI is
   linked). Include tables, columns, constraints, indexes, functions in `public` and `private`, RLS policies,
   triggers, grants, storage buckets and their policies. No row data.
2. Write it as one file, `supabase/migrations/<timestamp>_baseline_from_live.sql`. It must be newer than every version
   already in `supabase_migrations.schema_migrations`.
3. Check it: load it into an empty local Postgres (16 or newer) and compare object by object with live, as LifePath's
   README describes. Fix until they match.
4. Move `supabase/schema.sql` and the 8 older migrations to `supabase/archive/` with a short README saying they are
   superseded by the baseline.
5. Port the two tests, adjusted to BuildPath's paths, and add them to `package.json` scripts.
6. Update `README.md` ("Database") and `CLAUDE.md` with the new workflow: never change the schema by hand in the SQL
   editor without saving the change in `supabase/migrations/`.
7. Record the baseline as already applied in the live database: one `insert` into
   `supabase_migrations.schema_migrations` with the baseline's version. Live already has these objects, so the
   baseline must never be *run* there. Check the live migration list afterwards.

**PAID: ask first.** A staging Supabase project may cost money, so ask Martin whether to create one (he set up
LifePath's staging himself). Until he answers, test migrations on the local throwaway database and keep going. If he
says yes, build staging from the baseline with `supabase db push` and point local `.env.local` at it; from then on,
every migration goes to staging first, then live.

**Done when:** a fresh database built from `supabase/migrations/` matches live, both tests pass, and the 14 tables
are in the repo.

## Phase 1. Set up `lib/core/` and the confidence scale

**Why now:** BuildPath has three confidence systems already: a 0–1 `confidence` in the database, 0–100
`EVIDENCE_WEIGHTS` in `lib/verticals/core/evidence.ts`, and `confirmed` / `candidate` status in the demo verticals.
LifePath had six and spent November unifying them. Switching now, with little data, is cheap.

**Copy from LifePath:** `lib/confidence-scale.ts` (whole), `docs/confidence-scale/` (read all four docs before
starting), the `20270102100000_confidence_scale.sql` family of migrations, `lib/fact-confidence.ts`,
`lib/date-confidence.ts`, `lib/fuzzy-date.ts`, and the tests `confidence-scale.test.cjs`,
`confidence-scale.integration.mjs` and `confidence-writer-guard.test.cjs`.

The scale (keep the numbers and the rules exactly; change only the source names):

| Score | Meaning | BuildPath sources |
| --- | --- | --- |
| 10 | Locked as true by a person | a locked field |
| 9 | Entered or confirmed by a person | typed in or confirmed by the team |
| 8 | Confirmed by another party | approved by the client, confirmed by the sub |
| 7 | Official record | signed contract, permit, inspection report, signed change order |
| 6 | Trusted import | supplier invoice or receipt, sub's invoice, QuickBooks, spreadsheet round trip, Buildertrend/JobTread export |
| 5 | Read from the file itself | photo time and GPS, document metadata |
| 4 | Sources agree | two independent sources agree |
| 3 | Worked out from one source | a text or email from the client, a call note, a place lookup, an auto-merge |
| 2 | Approximate | "end of next week", "around $4k" |
| 1 | Guess | an AI draft not yet looked at |

Rules to carry over unchanged: only a person can change a fact scored 9 or 10; agreement between independent sources
raises a 1–3 fact to 4, never higher; worked-out facts are capped at 4; every stored score keeps the score it replaced
so Undo can put it back; a weaker incoming value never overwrites a stronger stored one (it goes to
`fact_disagreements` in Phase 3).

Steps:

1. Create `lib/core/` with `scope.ts` and `confidence-scale.ts` (ported, BuildPath source names).
2. Port the database side: the scoring functions and the gate, in the `private` schema, renamed from
   `lifepath_private`. Store scores the same way LifePath does (a `confidence_scores` jsonb per record; a
   `confidence_score` + `confidence_source` on link tables).
3. Add those columns to `project_events`, `relationships`, `evidence_links`, `change_orders`, `daily_logs`,
   `extraction_candidates` and `people` / `companies`. Backfill from the old values with a mapping like LifePath's
   `scoreFromPercent` and `LEGACY_WORD_SCORES`. Keep the old columns for now.
4. Point `lib/verticals/core/evidence.ts` at the new scale and drop `EVIDENCE_WEIGHTS`.
5. Port the parity test so the TypeScript rules and the database rules are checked against each other case by case.

**Done when:** every automatic writer names a source, every stored fact has a 1–10 score, and the parity test passes.

## Phase 2. Records index and locked fields

**Copy from LifePath:** the `entries` / `entry_links` / `entry_evidence` definitions in the baseline,
`lib/entry-records.ts`, `lib/record-connections.ts`, `lib/field-locks.ts`, and the database functions
`guard_locked_fields`, `lock_paths`, `lock_bypass`, `drop_record_locks`, plus the `locked_fields` and `lock_findings`
tables.

Steps:

1. Add `records`: one row per job-level record (event, change order, daily log, person, company, place, document),
   with `project_id` (or `organization_id`), `kind`, `source_table`, `source_id`, `title`, start/end with precision,
   `visibility`, `confidence_scores` and `merged_into_id`. Keep the domain tables as they are; `records` is the
   shared index, as `entries` is in LifePath.
2. Keep each table's `records` row in step with a trigger, as LifePath does.
3. Repoint `relationships` and `evidence_links` at `records` ids. Add `generated boolean` so automatic links can be
   told apart and undone.
4. Add `locked_fields` with the guard trigger. Lockable to start with: `change_orders` (amount, approved date, scope),
   `projects` (contract value, start and end dates, address) and `companies` (legal name, tax ID status).
   Locking requires `manage_project`.
5. Add a lock control to the change-order and job-details screens.

**Done when:** an automatic write can't change a locked field (test it in the database, not just the UI).

## Phase 3. Make automatic changes safe

**Copy from LifePath:** `automation_log`, `automation_feedback`, `record_fact_evidence`, `record_fact_history` and
`fact_disagreements`, plus `lib/automation.ts`, `lib/automation-server.ts`, `lib/automation-client.ts`,
`lib/automation-preview-server.ts` and `lib/fact-disagreements.ts`. Also LifePath's Changes page (`app/changes/` and
`components/automatic-changes.tsx`).

Steps:

1. Port the tables, scoped to `project_id`.
2. Port `UndoStep` and `validUndoSteps` unchanged. Rewrite `UNDO_TABLES` and `UNDO_FUNCTIONS` for BuildPath's tables.
   Undo runs with the signed-in user's own permissions, so RLS still applies.
3. Wrap every existing automatic writer (field processing, extraction, daily-log drafts, change-order drafts) so it
   logs what it did and how to undo it.
4. Add a **Changes** module per job: everything done automatically, newest first, each with Undo. Add it to
   `moduleAllowed` in `components/workspace.tsx` behind `view_timeline`.
5. Record field history with each change's source, score and document, so a dispute can show where every date and
   dollar amount came from.
6. Show disagreements on the job ("the client's email says the 14th, the schedule says the 21st") with a one-tap pick.
7. Record each correction in `automation_feedback` so the same automatic mistake isn't repeated.

**Done when:** every automatic change on a job appears in Changes and can be undone in one tap.

## Phase 4. File field captures automatically

**Copy from LifePath:** `lib/photo-metadata.ts`, `lib/photo-moments.ts`, `lib/photo-hash-server.ts`,
`lib/photo-duplicates.ts`, `lib/photo-display-copies-server.ts`, `lib/photo-orientation.ts`, `lib/photo-time.ts` and
the `photo_originals` / `photo_display_copies` tables.

Steps:

1. Read capture time and GPS from every uploaded photo before anything re-encodes it. (The demo verticals'
   `components/verticals/ui.tsx` re-encodes and drops this data, so keep the original.)
2. Use GPS and time to file each capture to its job and day, at score 5, logged with Undo.
3. Group photos into moments: a new moment after 90 minutes without photos or a change of place
   (`MOMENT_GAP_MINUTES`). Each moment becomes one daily-log entry.
4. Hash each upload and skip exact duplicates (the same photo from the phone and from an email).
5. Make small display copies for job pages; keep originals for downloads and the closeout package.

**Done when:** a day of jobsite photos lands on the right job and day with no questions, grouped by visit, with every
step undoable.

## Phase 5. Merge duplicates automatically

**Copy from LifePath:** `lib/record-duplicates.ts`, `lib/record-auto-merge.ts`, `lib/record-reconciliation.ts`, the
`record_merge_history` table and the database functions `auto_merge`, `merge_keys`, `merge_key_columns` and
`merge_life_events_reversible`.

Steps:

1. Port duplicate detection for companies and people (organization scope) and places and events (project scope).
2. Merge obvious duplicates automatically ("ABC Electric" and "ABC Electrical LLC", the same person entered by two
   PMs), keep the full before and after in `record_merge_history`, and show Unmerge on the record.
3. Keep LifePath's split: block exact repeats where they're clearly a mistake; offer "use the existing one?" for
   people and companies.
4. Run it nightly (Phase 6's cron) and right after imports.

**Done when:** a merge can be undone and leaves every link and document pointing where it pointed before.

## Phase 6. Cap AI spending and add nightly jobs

**Copy from LifePath:** `lib/ai-quota.ts`, `lib/paid-lookups.ts`, `lib/background-job.ts`, `lib/cron-auth.ts`,
`lib/maintenance.ts` and the `crons` section of `vercel.json`.

Steps:

1. Daily limits per account by feature (text, documents, vision). An owner account with no limits, held in a
   private table only the database can read.
2. A monthly cap across all accounts; when it's reached, AI features say so plainly and fall back to what works
   without AI.
3. An "AI help" on/off setting per user.
4. Nightly jobs: duplicate cleanup, finishing pending extractions, and a morning "what changed on your jobs" summary
   (built, but not emailed until Martin approves an email service).

Use LifePath's numbers as the starting defaults, and keep them in one config file so they're easy to change: daily
limits of 150 text, 40 documents and 200 vision calls per account, and monthly caps across all accounts of AI $25,
storage $10 over the Supabase plan and place lookups $10 (the caps Martin set for LifePath on Oct 30 2026).

**PAID: ask first** before signing up for an email service for the morning summary.

## Phase 7. Bring data in

**Copy from LifePath:** `lib/spreadsheet-roundtrip.ts`, `lib/spreadsheet-xlsx.ts`, `lib/spreadsheet-upload.ts`,
`lib/spreadsheet-undo.ts`, `lib/spreadsheet-reference.ts`, `lib/export-tables.ts`, `lib/export-check.ts` and
`lib/import-matching.ts`.

Steps:

1. **Spreadsheet round trip:** export a job (or the company's subs and vendors) with every field, even empty ones,
   one tab per record type and hidden record IDs. Re-import with a preview of fills, changes and new rows. Never
   delete from an import. Never change a locked field. Ask before overwriting a value scored 9 or higher. Every
   import can be undone.
2. **Export uploads:** take a Buildertrend or JobTread export file and fill in blanks the same way. Upload first;
   API connections come later.
3. Copy `document_facts`' extra fields onto `extraction_candidates`: source page, excerpt and match status, so every
   extracted date or amount links back to its spot in the PDF.

## Phase 8. Open the job to outsiders

**Copy from LifePath:** `lib/sharing-levels.ts`, `lib/item-sharing.ts` and the `item_shares` table, the event
guestbook (`event_guestbooks`, `event_guestbook_entries`, `event_guestbook_attempts`, `lib/event-guestbook.ts`,
`lib/event-guestbook-server.ts`, `docs/event-guestbook/`) and `managed_timelines` for the free-seat pattern.

Steps:

1. Client portal levels: **Basics** (progress, schedule, photos), **Selections**, **Money** (change orders, draws,
   invoices), **Custom**. Never shared at any level: internal notes, margins, sub pricing, other bids.
2. Share one item with one person (a single change order or inspection report) without opening the whole job.
3. Guest upload links: a sub, inspector or homeowner adds photos and a note to a job from a link and a first name, no
   account. Copy the guestbook's protections: token format, size limits, payload hash and an attempts table.
   Submissions arrive in Changes and can be removed.
4. Free homeowner and sub seats that see only their slice, built so they want a paid account of their own.

## Phase 9. Demo and billing

**Copy from LifePath:** `lib/demo.ts`, the `20270107100000_read_only_demo_account.sql` migration, `lib/billing.ts`,
`lib/billing-webhook.ts`, `lib/plan-prices.ts`, `lib/stripe-error.ts`, `lib/error-tracking.ts`.

Steps:

1. A read-only demo account for a fictional builder with three jobs, enforced by the database. Seed it with invented
   companies and people only, never real data.
2. A live demo window on the landing page that keeps visitors signed in to the demo.
3. Stripe billing with company plans and seats.

Build the billing code and the plans page behind a switch that stays off, so it's ready the moment Stripe is approved.

**PAID: ask first.** Stripe and Sentry cost money. Ask Martin before turning either on, and confirm the plan names
and prices with him at the same time.

---

## Do not port

Family tree and kin links, Family Wings, obituary import, LivingLegacy, LifeVault, family journals and recipes,
Virtual Garage, collectibles and keepsake orders, holidays and traditions, rediscovery prompts, life chapters, Story
Studio, interviews, medical appointments, time capsules, and face recognition (jobsite workers haven't consented;
tag people by name instead).

## Reporting

At the end of each session, say which phase and step you reached, what is live (with preview URLs for screen
changes), each judgment call you made and why, and which paid services are waiting on Martin.
Update the checklist below in this file as phases finish.

- [x] Phase 0. Database in the repo (Dec 2 2026; no staging project: Martin declined Dec 2 2026, so migrations are tested on a local throwaway database)
- [x] Phase 1. `lib/core/` and the confidence scale (Dec 2 2026; `fact_disagreements` and locked fields plug into the gate in Phases 2 and 3)
- [x] Phase 2. Records index and locked fields (Dec 2 2026; no places table yet, so no place records; existing screens still read links by type and id)
- [x] Phase 3. Automatic changes made safe (Dec 2 2026; the database writes the log itself; photo previews not ported)
- [x] Phase 4. Field captures filed automatically
- [x] Phase 5. Duplicates merged automatically
- [x] Phase 6. AI caps and nightly jobs
- [x] Phase 7. Data in
- [x] Phase 8. Outsiders on the job (no draws or invoices to share yet)
- [x] Phase 9. Demo and billing (Dec 2 2026; Stripe and the plans approved Dec 3 2026: Crew $29 and Company $49 per person a month; billing stays off until the Stripe keys are in Vercel; Sentry and email on hold)
