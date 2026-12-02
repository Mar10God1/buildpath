// Ported from LifePath tests/confidence-scale.integration.mjs @ f664ba8
// The 10-point confidence scale's database side (supabase/migrations/*_core_confidence_scale.sql). Throwaway PGlite
// with every migration loaded; never connects to Supabase. Part 1 checks the database and
// lib/core/confidence-scale.ts decide every case the same way. Part 2 checks the gate: an import not overwriting
// what the team typed, agreement raising a guess to 4, a writer never claiming to be a person, AI drafts starting
// at 1, Undo restoring the score, and the fallback for rows with no stored score.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {fullSchemaDb, migrationFiles, MIGRATIONS} from './helpers/full-schema-db.mjs';
import * as scale from '../lib/core/confidence-scale.ts';

const db = await fullSchemaDb();
const q = async (sql, args = []) => (await db.query(sql, args)).rows;
const one = async (sql, args = []) => Object.values((await db.query(sql, args)).rows[0] ?? {})[0];

// ---- Part 1: the TypeScript rules and the database rules, case by case ----------------------------------------
let cases = 0;
for (const [src, s] of Object.entries(scale.SOURCE_SCORES)) {
  assert.equal(await one('select private.confidence_source_score($1)', [src]), s, `source ${src}`); cases++;
  assert.equal(await one('select private.confidence_source_score($1)', [src + ':detail']), s, `source ${src}:detail`); cases++;
}
assert.equal(await one(`select private.confidence_source_score('someone_new')`), 1, 'an unknown source is a guess');
for (let p = 0; p <= 100; p++) { assert.equal(await one('select private.confidence_score_from_percent($1)', [p]), scale.scoreFromPercent(p), `percent ${p}`); cases++; }
for (let i = 0; i <= 200; i++) {
  const f = i / 200;
  assert.equal(await one('select private.confidence_legacy_score($1::jsonb)', [JSON.stringify({confidence: f})]), scale.legacyScore({confidence: f}), `fraction ${f}`); cases++;
}
const legacy = [{}, {locked: true}, {userCorrected: true}, {manual_override: true}, {is_user_confirmed: true, confidence: 0.2}, {ai_generated: true, confidence: 0.99},
  {ai_generated: false, confidence: 0.99}, {confidence: 1, precision: 'month'}, {confidence: 1, precision: 'day'}, {confidence: 0.92, approximate: true}, {percent: 96}, {percent: 40, precision: 'week'},
  ...Object.keys(scale.LEGACY_WORD_SCORES).flatMap(w => [{confidence: w}, {status: w}, {confidence: w.toUpperCase()}, {status: w, precision: 'range'}]),
  ...Object.keys(scale.LEGACY_SOURCE_SCORES).flatMap(s => [{source: s}, {source: s + ':x'}, {source_type: s}, {source_type: s, precision: 'unknown'}]),
  {status: 'draft'}, {status: 'approved', source: 'receipt'}, {confidence: 'nonsense', source_type: 'quickbooks'}, {source: 'something:else'}];
for (const f of legacy) { assert.equal(await one('select private.confidence_legacy_score($1::jsonb)', [JSON.stringify(f)]), scale.legacyScore(f), 'legacy ' + JSON.stringify(f)); cases++; }
for (const row of [{confidence_score: 4}, {confidence: 0.5}, {confidence: 1, is_user_confirmed: false}, {is_user_confirmed: true, confidence: 0.1}, {confidence: null}, {}]) {
  if (row.confidence_score) continue;
  assert.equal(await one(`select private.confidence_link_legacy_score('relationships',$1::jsonb)`, [JSON.stringify(row)]), scale.linkScore(row), 'link ' + JSON.stringify(row)); cases++;
}
for (const p of ['exact', 'day', 'week', 'month', 'range', 'unknown']) for (const side of ['start', 'end']) {
  assert.equal(await one(`select private.confidence_rough_date('project_events',$1,$2::jsonb)`, [side, JSON.stringify({date_precision: p})]), scale.roughDate({date_precision: p}, side), `rough ${p}`); cases++;
}
// decide(): every pair of values below, at every pair of scores, from two different kinds of source and from the same.
const day = (d, p = 'day') => ({start_at: d + 'T00:00:00+00:00', date_precision: p});
// The gate always compares a fact with itself, so values are paired within one shape (text, a date group, …).
const shapes = [
  ['', null, 'Austin', ' austin ', 'Dallas', 'Round Rock, TX', '12 Main St, Round Rock, TX'],
  ['', '2026', '2026-06', '2026-06-12', '2027-01-02'],
  [{city: 'Austin'}, {city: ' AUSTIN'}, {city: 'Dallas'}, {city: ''}, {city: null}],
  [{address: 'Round Rock, TX'}, {address: '12 Main St, Round Rock, TX'}, {address: '9 Elm St, Austin, TX'}],
  [day('2026-06-01', 'month'), day('2026-06-12'), day('2026-07-12'), day('2026-06-12', 'exact'), day('2026-06-08', 'week'), day('2026-06-01', 'unknown'),
   day('2026-06-01', 'range'), {start_at: null, date_precision: 'exact'}, {start_at: null, date_precision: 'month'}],
  [{log_date: '2026-06-12'}, {log_date: '2026-06-13'}, {log_date: null}],
  [{amount: 4000}, {amount: 4250.5}, {amount: null}],
  [{cost_impact: 0}, {cost_impact: 1200}, {schedule_impact_days: 3}],
  [{line_items: []}, {line_items: [{description: 'Outlet', amount: 450}]}, {line_items: [{description: 'Outlet', amount: 450}, {description: 'Wire', amount: 50}]}],
];
const scores = [1, 2, 3, 4, 5, 6, 8, 9, 10];
const sources = [['email', 'receipt'], ['email', 'email'], ['quickbooks:a', 'quickbooks:b'], ['Quickbooks:a ', 'quickbooks:a;4'], ['agreement:email+receipt', 'photo_metadata'], [null, 'receipt']];
const batch = [];
for (const values of shapes) for (const cur of values) for (const nxt of values) for (const cs of scores) for (const ns of scores) for (const [a, b] of sources)
  batch.push({cur, nxt, cs, ns, a, b, want: scale.decide({value: cur, score: cs, source: a}, {value: nxt, score: ns, source: b})});
const got = await q(`select (c->>'i')::int i, private.confidence_decide(c->'cur',(c->>'cs')::int,c->>'a',c->'nxt',(c->>'ns')::int,c->>'b') d
  from jsonb_array_elements($1::jsonb) c`, [JSON.stringify(batch.map((c, i) => ({...c, i})))]);
for (const {i, d} of got) { const c = batch[i]; assert.equal(d, c.want, `decide ${JSON.stringify(c)}`); cases++; }
assert.equal(got.length, batch.length);
console.log(`PASS the database and lib/core/confidence-scale.ts agree on ${cases} cases.`);

// ---- Part 2: the gate --------------------------------------------------------------------------------------------
const [TEAM, CREW, NOBODY] = ['00000000-0000-4000-8000-0000000000c1', '00000000-0000-4000-8000-0000000000c2', '00000000-0000-4000-8000-0000000000c3'];
const ORG = '00000000-0000-4000-8000-0000000000a1', PROJECT = '00000000-0000-4000-8000-0000000000b1';
await db.exec(`
insert into auth.users(id,email) values('${TEAM}','team@example.invalid'),('${CREW}','crew@example.invalid'),('${NOBODY}','nobody@example.invalid');
insert into public.organizations(id,name,created_by) values('${ORG}','Example Builders','${TEAM}');
insert into public.organization_members(organization_id,user_id,role) values('${ORG}','${TEAM}','owner');
insert into public.projects(id,organization_id,name,created_by) values('${PROJECT}','${ORG}','Example Remodel','${TEAM}');
insert into public.project_field_contributors(project_id,user_id) values('${PROJECT}','${CREW}');`);
// who: {user} a signed-in person; {writer} an automatic writer (optionally inside a person's request); {} the service role.
const as = async (who, fn) => {
  await db.exec(`select set_config('request.jwt.claim.sub','${who.user ?? ''}',false), set_config('buildpath.writer','${who.writer ?? ''}',false), set_config('buildpath.undo','${who.undo ? 'on' : ''}',false)`);
  try { return await fn(); }
  finally { await db.exec(`select set_config('request.jwt.claim.sub','',false), set_config('buildpath.writer','',false), set_config('buildpath.undo','',false)`); }
};
const team = {user: TEAM}, crew = {user: CREW}, service = {}, w = (writer, user = TEAM) => ({writer, user});
const score = (table, id, field) => one('select public.fact_confidence($1,$2,$3)', [table, id, field]);
const event = (who, cols = {}) => as(who, () => one(`insert into public.project_events(project_id,event_type,title,description,start_at,date_precision,confidence)
  values($1,'milestone',$2,$3,$4,$5,$6) returning id`, [PROJECT, cols.title ?? 'Framing inspection', cols.description ?? null, cols.start_at ?? null, cols.date_precision ?? 'exact', cols.confidence ?? null]));
const field = (id, col) => one(`select ${col} from public.project_events where id=$1`, [id]);

// 1. An import does not overwrite what the team typed; a blank the team left is still filled and scored.
const insp = await event(team);
assert.equal(await score('project_events', insp, 'title'), 9, 'typed by the team');
await as(w('receipt'), () => q(`update public.project_events set title='Rough-in inspection' where id=$1`, [insp]));
assert.equal(await field(insp, 'title'), 'Framing inspection', 'the import did not overwrite the team');
await as(w('receipt'), () => q(`update public.project_events set description='Passed, see receipt' where id=$1`, [insp]));
assert.equal(await field(insp, 'description'), 'Passed, see receipt');
assert.equal(await score('project_events', insp, 'description'), 6);
await as(team, () => q(`update public.project_events set title='Final inspection' where id=$1`, [insp]));
assert.equal(await field(insp, 'title'), 'Final inspection', "a person's own later edit always goes through");
assert.equal(await score('project_events', insp, 'title'), 9);
// One refused field does not block the rest of the same write.
await as(w('quickbooks'), () => q(`update public.project_events set title='From QuickBooks', cost_impact=1250.50, schedule_impact_days=2 where id=$1`, [insp]));
assert.deepEqual((await q(`select title, cost_impact::text, schedule_impact_days from public.project_events where id=$1`, [insp]))[0], {title: 'Final inspection', cost_impact: '1250.50', schedule_impact_days: 2});
assert.equal(await score('project_events', insp, 'cost_impact'), 6);

// 2. A sub's entry (8) survives a later import (6), and an automatic writer can never claim to be a person.
// (Daily logs: the consultation audit trigger keeps people outside the organization off project_events.)
const logField = (id, col) => one(`select ${col} from public.daily_logs where id=$1`, [id]);
const deliv = await as(w('place_lookup'), () => one(`insert into public.daily_logs(project_id,log_date,deliveries) values($1,'2026-06-10','Lumber') returning id`, [PROJECT]));
assert.equal(await score('daily_logs', deliv, 'deliveries'), 3);
await as(crew, () => q(`update public.daily_logs set deliveries='Lumber and trusses' where id=$1`, [deliv]));
assert.equal(await score('daily_logs', deliv, 'deliveries'), 8, 'someone outside the team scores 8');
assert.equal(await one(`select confidence_scores->'deliveries'->>'src' from public.daily_logs where id=$1`, [deliv]), 'subcontractor');
await as(w('receipt'), () => q(`update public.daily_logs set deliveries='Drywall' where id=$1`, [deliv]));
assert.equal(await logField(deliv, 'deliveries'), 'Lumber and trusses');
await as(w('team'), () => q(`update public.daily_logs set deliveries='Drywall' where id=$1`, [deliv]));
assert.equal(await logField(deliv, 'deliveries'), 'Lumber and trusses', 'a writer naming itself "team" is capped at 8 and cannot beat an 8');
await as(w('lock'), () => q(`update public.daily_logs set deliveries='Drywall' where id=$1`, [deliv]));
assert.equal(await logField(deliv, 'deliveries'), 'Lumber and trusses');

// 3. Two independent sources agreeing raise a guess to 4, never higher; the same kind of source does not.
const pour = await event(w('ai_draft'), {title: 'Slab pour'});
assert.equal(await score('project_events', pour, 'title'), 1);
await as(w('ai_draft'), () => q(`update public.project_events set title=' slab pour' where id=$1`, [pour]));
assert.equal(await score('project_events', pour, 'title'), 1, 'the same source agreeing with itself raises nothing');
await as(w('email'), () => q(`update public.project_events set title=' slab pour' where id=$1`, [pour]));
assert.equal(await score('project_events', pour, 'title'), 4);
assert.equal(await field(pour, 'title'), 'Slab pour', 'the stored spelling stays');
await as(w('receipt'), () => q(`update public.project_events set title='Slab pour' where id=$1`, [pour]));
assert.equal(await score('project_events', pour, 'title'), 4, 'a third agreeing source keeps it at 4');
// A lower score never overwrites; a higher one does and keeps what it replaced.
await as(w('email'), () => q(`update public.project_events set title='Driveway pour' where id=$1`, [pour]));
assert.equal(await field(pour, 'title'), 'Slab pour');
await as(w('supplier_invoice'), () => q(`update public.project_events set title='Slab and footing pour' where id=$1`, [pour]));
assert.equal(await field(pour, 'title'), 'Slab and footing pour');
assert.deepEqual(await one(`select confidence_scores->'title'->'prev' from public.project_events where id=$1`, [pour]), {s: 4, src: 'agreement:ai_draft+email'});

// 4. Undo restores the score a change replaced (rule 8).
await as({undo: true, user: TEAM}, () => q(`update public.project_events set title='Slab pour' where id=$1`, [pour]));
assert.equal(await score('project_events', pour, 'title'), 4, 'undo put the earlier score back');
await as({writer: 'undo', user: TEAM}, () => q(`update public.project_events set title='slab pour (undone twice)' where id=$1`, [pour]));
assert.equal(await one(`select confidence_scores ? 'title' from public.project_events where id=$1`, [pour]), false, 'with nothing earlier to restore, the entry is removed');

// 5. A rough date is a 2 even when the team typed it, so a receipt can refine it; never the other way.
const roof = await event(team, {title: 'Roofing', start_at: '2026-06-01T00:00:00Z', date_precision: 'month'});
assert.equal(await score('project_events', roof, 'start'), 2);
assert.equal(await score('project_events', roof, 'title'), 9);
await as(w('receipt'), () => q(`update public.project_events set start_at='2026-06-12T00:00:00Z', date_precision='day' where id=$1`, [roof]));
assert.equal(await one(`select date_precision from public.project_events where id=$1`, [roof]), 'day');
assert.equal(await score('project_events', roof, 'start'), 6);
await as(w('email'), () => q(`update public.project_events set start_at='2026-06-20T00:00:00Z' where id=$1`, [roof]));
assert.equal(await one(`select to_char(start_at at time zone 'utc','YYYY-MM-DD') from public.project_events where id=$1`, [roof]), '2026-06-12');
await as(team, () => q(`update public.project_events set start_at='2026-07-01T00:00:00Z', date_precision='week' where id=$1`, [roof]));
assert.equal(await score('project_events', roof, 'start'), 2, 'the team moving it to "that week" is approximate again');
// An event with no date at all is fillable by anything (a precision on its own is not a value).
const undated = await event(team, {title: 'Punch list', date_precision: 'unknown'});
await as(w('email'), () => q(`update public.project_events set start_at='2026-08-03T00:00:00Z', date_precision='day' where id=$1`, [undated]));
assert.equal(await one(`select start_at is not null from public.project_events where id=$1`, [undated]), true);
assert.equal(await score('project_events', undated, 'start'), 3);

// 6. AI drafts start at 1 whoever's request made them, and become the person's when sent or finalized.
const co = await as(team, () => one(`insert into public.change_orders(project_id,number,title,amount,ai_generated) values($1,1,'Add outlet',450,true) returning id`, [PROJECT]));
assert.equal(await score('change_orders', co, 'amount'), 1, 'an AI draft made inside a person\'s request, undeclared');
const co2 = await as(w('ai_draft'), () => one(`insert into public.change_orders(project_id,number,title,amount,ai_generated) values($1,2,'Move wall',4000,true) returning id`, [PROJECT]));
assert.equal(await score('change_orders', co2, 'title'), 1);
await as(team, () => q(`update public.change_orders set amount=475 where id=$1`, [co]));
assert.equal(await score('change_orders', co, 'amount'), 9, 'the figure the team corrected');
assert.equal(await score('change_orders', co, 'title'), 1, 'the rest is still a draft');
await as(team, () => q(`update public.change_orders set status='sent', sent_at=now() where id=$1`, [co]));
assert.equal(await score('change_orders', co, 'title'), 9, 'sending it means a person looked at it');
assert.deepEqual(await one(`select (confidence_scores->'*') - 'at'::text from public.change_orders where id=$1`, [co]), {s: 9, src: 'team_confirm', prev: {s: 1, src: 'ai_draft'}});
await as(w('ai_draft'), () => q(`update public.change_orders set title='Add two outlets', amount=900 where id=$1`, [co]));
assert.deepEqual((await q(`select title, amount::text from public.change_orders where id=$1`, [co]))[0], {title: 'Add outlet', amount: '475.00'}, 'a redraft cannot touch a sent change order');
const log = await as(team, () => one(`insert into public.daily_logs(project_id,log_date,summary,ai_generated) values($1,'2026-06-12','Framed second floor',true) returning id`, [PROJECT]));
assert.equal(await score('daily_logs', log, 'summary'), 1);
await as(team, () => q(`update public.daily_logs set status='final' where id=$1`, [log]));
assert.equal(await score('daily_logs', log, 'summary'), 9);
// Regenerating a draft replaces what the AI wrote and leaves what a person changed.
const redraft = await as(w('ai_draft'), () => one(`insert into public.daily_logs(project_id,log_date,summary,weather,ai_generated) values($1,'2026-06-15','First draft','Sunny',true) returning id`, [PROJECT]));
await as(team, () => q(`update public.daily_logs set weather='Rain after 2pm' where id=$1`, [redraft]));
await as(w('ai_draft'), () => q(`insert into public.daily_logs(project_id,log_date,summary,weather,ai_generated) values($1,'2026-06-15','Second draft','Clear',true)
  on conflict(project_id,log_date) do update set summary=excluded.summary, weather=excluded.weather`, [PROJECT]));
assert.deepEqual((await q(`select summary, weather from public.daily_logs where id=$1`, [redraft]))[0], {summary: 'Second draft', weather: 'Rain after 2pm'});
const typed = await as(team, () => one(`insert into public.daily_logs(project_id,log_date,summary) values($1,'2026-06-13','Rain day') returning id`, [PROJECT]));
assert.equal(await score('daily_logs', typed, 'summary'), 9, 'a log a person typed');
// Extraction candidates are always drafts until a person accepts them.
const job = await one(`insert into public.ingestion_jobs(project_id,storage_path,file_name) values($1,'x/y.pdf','y.pdf') returning id`, [PROJECT]);
const cand = await as(team, () => one(`insert into public.extraction_candidates(job_id,project_id,candidate_type,proposed_value,confidence) values($1,$2,'cost','{"amount":1200}',0.93) returning id`, [job, PROJECT]));
assert.equal(await score('extraction_candidates', cand, 'proposed_value'), 1);
await as(team, () => q(`update public.extraction_candidates set status='accepted', reviewed_by=$2, reviewed_at=now() where id=$1`, [cand, TEAM]));
assert.equal(await score('extraction_candidates', cand, 'proposed_value'), 9);

// 7. A browser cannot hand in its own scores.
const forged = await as(crew, () => one(`insert into public.daily_logs(project_id,log_date,summary,confidence_scores) values($1,'2026-06-14','Forged','{"*":{"s":10,"src":"lock"}}') returning id`, [PROJECT]));
assert.equal(await score('daily_logs', forged, 'summary'), 8);
await as(crew, () => q(`update public.daily_logs set confidence_scores='{"*":{"s":10,"src":"lock"}}' where id=$1`, [forged]));
assert.equal(await score('daily_logs', forged, 'summary'), 8);

// 8. People and companies (organization scope).
const person = await as(team, () => one(`insert into public.people(organization_id,first_name,email) values($1,'Sam','sam@example.invalid') returning id`, [ORG]));
assert.equal(await score('people', person, 'email'), 9);
await as(w('email'), () => q(`update public.people set email='other@example.invalid', phone='512-555-0100' where id=$1`, [person]));
assert.deepEqual((await q(`select email, phone from public.people where id=$1`, [person]))[0], {email: 'sam@example.invalid', phone: '512-555-0100'});
assert.equal(await score('people', person, 'phone'), 3);
const outsider = await as({user: NOBODY}, () => one(`insert into public.companies(organization_id,name) values($1,'Outside Co') returning id`, [ORG]));
assert.equal(await score('companies', outsider, 'name'), 8, 'someone outside the organization is never the team');

// 9. Links: one score per row.
const rel = cols => `insert into public.relationships(project_id,from_type,from_id,relationship_type,to_type,to_id,confidence,is_user_confirmed)
  values('${PROJECT}','project_event','${cols.from}','impacts','project_activity','${cols.to ?? insp}',${cols.confidence ?? 'null'},${cols.confirmed ?? false}) returning id`;
const link = await as(team, () => one(rel({from: insp, confidence: 1, confirmed: true})));
assert.deepEqual((await q(`select confidence_score, confidence_source from public.relationships where id=$1`, [link]))[0], {confidence_score: 9, confidence_source: 'team'});
await as(w('inferred'), () => q(`update public.relationships set relationship_type='blocks' where id=$1`, [link]));
assert.equal(await one(`select relationship_type from public.relationships where id=$1`, [link]), 'impacts', 'an automatic writer cannot change a link a person made');
const guess = await as(w('inferred'), () => one(rel({from: pour, confidence: 0.6})));
assert.deepEqual((await q(`select confidence_score, confidence_source from public.relationships where id=$1`, [guess]))[0], {confidence_score: 3, confidence_source: 'inferred'});
await as(w('ai_draft'), () => q(`update public.relationships set relationship_type='blocks' where id=$1`, [guess]));
assert.equal(await one(`select relationship_type from public.relationships where id=$1`, [guess]), 'impacts', 'lower never overwrites higher');
await as(w('inferred'), () => q(`update public.relationships set confidence_score=8 where id=$1`, [guess]));
assert.equal(await one(`select confidence_score from public.relationships where id=$1`, [guess]), 3, 'a writer cannot rescore a link on its own say-so');
await as(w('signed_contract'), () => q(`update public.relationships set relationship_type='blocks' where id=$1`, [guess]));
assert.deepEqual((await q(`select relationship_type, confidence_score from public.relationships where id=$1`, [guess]))[0], {relationship_type: 'blocks', confidence_score: 7});
const ev = await one(`insert into public.evidence(project_id,evidence_type) values($1,'document') returning id`, [PROJECT]);
await as(crew, () => q(`insert into public.evidence_links(evidence_id,entity_type,entity_id) values($1,'project_event',$2)`, [ev, insp]));
assert.deepEqual((await q(`select confidence_score, confidence_source from public.evidence_links where evidence_id=$1`, [ev]))[0], {confidence_score: 8, confidence_source: 'subcontractor'}, 'the link takes its project from the evidence');

// 10. Nobody signed in and nothing declared (service role, migrations): exactly as before, and reads fall back.
const old1 = await event(service, {title: 'Old import', confidence: 0.92});
assert.equal(await one(`select confidence_scores is null from public.project_events where id=$1`, [old1]), true);
assert.equal(await score('project_events', old1, 'title'), 6, 'the old 0–1 confidence');
assert.equal(scale.scoreFor((await q(`select * from public.project_events where id=$1`, [old1]))[0], 'title'), 6, 'lib/core reads the same row the same way');
const old2 = await event(service, {title: 'Older import'});
assert.equal(await score('project_events', old2, 'title'), 3, 'no score at all reads as 3');
await as(service, () => q(`update public.project_events set title='Renamed by a script' where id=$1`, [insp]));
assert.equal(await field(insp, 'title'), 'Renamed by a script');
await assert.rejects(score('profiles', insp, 'x'), /Unknown record type/);
for (const id of [insp, pour, roof, old1]) {
  const row = (await q(`select * from public.project_events where id=$1`, [id]))[0];
  for (const f of ['title', 'description', 'start', 'end', 'cost_impact'])
    assert.equal(scale.scoreFor(row, f), await score('project_events', id, f), `scoreFor and fact_confidence agree on ${row.title} / ${f}`);
}

// 11. The backfill: rows from before the scale get a default from their old values, and it is safe to run twice.
const file = migrationFiles().find(f => f.endsWith('_core_confidence_scale.sql'));
const sql = fs.readFileSync(`${MIGRATIONS}/${file}`, 'utf8');
const backfill = sql.slice(sql.indexOf('-- 5. Backfill'), sql.indexOf('-- 6. Triggers'));
assert.ok(backfill.includes('update public.project_events') && backfill.includes('update public.evidence_links'));
await db.exec(`set session_replication_role = replica;
 insert into public.relationships(project_id,from_type,from_id,relationship_type,to_type,to_id,confidence,is_user_confirmed)
  values('${PROJECT}','a','${old1}','r','b','${old1}',0.95,false),('${PROJECT}','a','${old2}','r','b','${old2}',0.4,true),('${PROJECT}','a','${roof}','r','b','${roof}',null,false);
 insert into public.change_orders(project_id,number,title,ai_generated,status) values('${PROJECT}',10,'Old draft',true,'draft'),('${PROJECT}',11,'Old sent',true,'sent'),('${PROJECT}',12,'Old typed',false,'draft');
 insert into public.extraction_candidates(job_id,project_id,candidate_type,proposed_value,status) values('${job}','${PROJECT}','cost','{}','pending'),('${job}','${PROJECT}','cost','{"a":1}','merged');
 set session_replication_role = origin;`);
const before = await q(`select id, confidence_scores from public.project_events where confidence_scores is not null order by id`);
await db.exec(backfill); await db.exec(backfill);
assert.deepEqual(await q(`select id, confidence_scores from public.project_events where id = any($1) order by id`, [before.map(r => r.id)]), before, 'rows that already have scores are left alone');
assert.equal(await one(`select confidence_scores->'*'->>'s' from public.project_events where id=$1`, [old1]), '6');
assert.equal(await one(`select confidence_scores->'*'->>'src' from public.project_events where id=$1`, [old2]), 'team');
assert.deepEqual((await q(`select confidence_score s, confidence_source src from public.relationships where from_type='a' order by confidence nulls last`)), [{s: 9, src: 'team'}, {s: 6, src: 'legacy'}, {s: 3, src: 'legacy'}]);
assert.deepEqual((await q(`select (confidence_scores->'*'->>'s')::int s from public.change_orders where number>=10 order by number`)).map(r => r.s), [1, 9, 9]);
assert.deepEqual((await q(`select (confidence_scores->'*'->>'s')::int s from public.extraction_candidates where status<>'accepted' order by status`)).map(r => r.s), [9, 1]);
for (const t of ['project_events', 'change_orders', 'daily_logs', 'extraction_candidates', 'people', 'companies'])
  assert.equal(await one(`select count(*)::int from public.${t} where confidence_scores is null`), 0, `every ${t} row has a score`);
for (const t of ['relationships', 'evidence_links'])
  assert.equal(await one(`select count(*)::int from public.${t} where confidence_score is null`), 0, `every ${t} row has a score`);
assert.equal(await one(`select count(*)::int from pg_trigger where tgname like 'consultation_audit_%' and tgenabled<>'O'`), 0, 'the audit triggers are back on');
console.log('PASS the gate: team edits, imports, agreement, undo, rough dates, AI drafts, links, the fallback and the backfill.');
await db.close();
