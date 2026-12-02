// Core Phase 3 in the database (supabase/migrations/*_core_automation.sql): the database logs what automatic writers
// do, Undo reverses it under the presser's own access, and corrections, field history and disagreements are kept.
// Throwaway PGlite with every migration loaded; never connects to Supabase.
import assert from 'node:assert/strict';
import {fullSchemaDb} from './helpers/full-schema-db.mjs';
import {fakeClient} from './helpers/fake-client.mjs';
import {undoAutomation, rejectedKeys, recentAutomation} from '../lib/core/automation-server.ts';
import {validUndoSteps, feedbackKeyFor, UNDO_TABLES, automationLabel, sourceWords} from '../lib/core/automation.ts';
import {DISAGREEMENT_TABLES, scoredFields, openDisagreement, disagreementPatch} from '../lib/core/fact-disagreements.ts';

const db = await fullSchemaDb();
const q = async (sql, args = []) => (await db.query(sql, args)).rows;
const one = async (sql, args = []) => Object.values((await db.query(sql, args)).rows[0] ?? {})[0];
const [OWNER, VIEWER, FIN, OTHER] = ['c1', 'c2', 'c3', 'c4'].map(x => '00000000-0000-4000-8000-0000000000' + x);
const ORG = '00000000-0000-4000-8000-0000000000a1', P = '00000000-0000-4000-8000-0000000000b1', ORG2 = '00000000-0000-4000-8000-0000000000a2';
await db.exec(`
insert into auth.users(id,email) values('${OWNER}','o@example.invalid'),('${VIEWER}','v@example.invalid'),('${FIN}','f@example.invalid'),('${OTHER}','x@example.invalid');
insert into public.organizations(id,name,created_by) values('${ORG}','Example Builders','${OWNER}'),('${ORG2}','Other','${OTHER}');
insert into public.organization_members(organization_id,user_id,role) values('${ORG}','${OWNER}','owner'),('${ORG}','${VIEWER}','viewer'),('${ORG}','${FIN}','viewer'),('${ORG2}','${OTHER}','owner');
insert into public.projects(id,organization_id,name,created_by) values('${P}','${ORG}','Example Remodel','${OWNER}');
insert into public.project_access_grants(project_id,user_id,role,permissions) values('${P}','${FIN}','finance','{}');`);
const as = async (who, fn) => {
  await new Promise(done => setTimeout(done, 3)); // PGlite's clock ticks in milliseconds
  await db.exec(`select set_config('request.jwt.claim.sub','${who.user ?? ''}',false), set_config('buildpath.writer','${who.writer ?? ''}',false)`);
  if (who.rls) await db.exec('set role authenticated');
  try { return await fn(); } finally { await db.exec(`reset role; select set_config('request.jwt.claim.sub','',false), set_config('buildpath.writer','',false)`); }
};
const ai = (fn, writer = 'ai_draft') => as({user: OWNER, writer}, fn);
const person = fn => as({user: OWNER}, fn);
const row = async (t, id) => (await q(`select * from public.${t} where id=$1`, [id]))[0];
const logs = async id => q(`select * from public.automation_log where record_id=$1 order by created_at, id`, [id]);
const last = async id => (await logs(id)).at(-1);
const owner = fakeClient(db, OWNER), viewer = fakeClient(db, VIEWER), fin = fakeClient(db, FIN), other = fakeClient(db, OTHER);
const refused = (fn, re, m) => assert.rejects(fn, e => re.test(String(e.message)) || assert.fail(m + ' got: ' + e.message), m);

// 1. What is logged ---------------------------------------------------------------------------------------------------
const mine = await person(() => one(`insert into public.project_events(project_id,event_type,title,start_at) values($1,'milestone','Typed in','2026-06-01T00:00:00Z') returning id`, [P]));
assert.equal((await logs(mine)).length, 0, 'a person\'s own work is not an automatic change');
const ev = await ai(() => one(`insert into public.project_events(project_id,event_type,title,start_at) values($1,'milestone','Framing inspection','2026-06-12T15:00:00Z') returning id`, [P]));
let l = await last(ev);
assert.equal(l.kind, 'project_events.insert'); assert.equal(l.title, 'Framing inspection'); assert.equal(l.source, 'ai_draft'); assert.equal(l.user_id, OWNER);
assert.ok(validUndoSteps(l.undo)); assert.ok(l.batch_id);
for (const t of UNDO_TABLES) assert.equal(await one(`select count(*)::int from pg_trigger where tgname='zy_track_changes' and tgrelid=('public.'||$1)::regclass`, [t]), 1, t + ' is tracked');
assert.equal(await one(`select count(*)::int from pg_trigger where tgname='zy_track_changes'`), UNDO_TABLES.size);
assert.equal(automationLabel('project_events.insert'), 'Added to the timeline'); assert.equal(sourceWords('document:abc'), 'a document');

// Nobody can plant an Undo.
for (const c of [owner, viewer]) {
  assert.ok((await c.from('automation_log').insert({project_id: P, kind: 'x', title: 'x', undo: [{op: 'delete', table: 'change_orders', match: {project_id: P}}]})).error, 'no inserts');
  assert.ok((await c.from('automation_log').update({undo: []}).eq('id', l.id).select('id')).error, 'no rewriting steps');
  assert.ok((await c.from('automation_log').delete().eq('id', l.id)).error, 'no deletes');
}

// 2. Who may see and undo it -------------------------------------------------------------------------------------------
assert.equal((await recentAutomation(owner, P)).length, 1); assert.equal((await recentAutomation(viewer, P)).length, 1);
assert.equal((await recentAutomation(other, P)).length, 0, 'another company sees nothing');
await refused(() => undoAutomation(viewer, l.id), /do not have access/, 'a viewer cannot undo');
assert.ok(await row('project_events', ev)); assert.equal((await last(ev)).undone_at, null, 'and it is not marked undone');
await refused(() => undoAutomation(other, l.id), /could not be found/, 'another company cannot undo');

// 3. Undo an insert ----------------------------------------------------------------------------------------------------
assert.deepEqual(await undoAutomation(owner, l.id), {undone: 1, kept: 0, reason: null});
assert.equal(await row('project_events', ev), undefined);
l = (await q('select * from public.automation_log where id=$1', [l.id]))[0];
assert.ok(l.undone_at); assert.equal(l.undone_by, OWNER);
const key = feedbackKeyFor('project_events', {title: ' Framing Inspection', start_at: '2026-06-12T15:00:00+00:00'});
assert.ok((await rejectedKeys(owner, P, 'project_events', [key, 'other'])).has(key), 'the undone guess is remembered');
assert.deepEqual(await undoAutomation(owner, l.id), {undone: 0, kept: 0, reason: null}, 'undoing twice does nothing');
await owner.from('automation_log').update({undone_at: null}).eq('id', l.id).select('id');
assert.ok((await q('select undone_at from public.automation_log where id=$1', [l.id]))[0].undone_at, 'stays undone');

// 4. Undo an update: the value and the score come back; a person's later edit stays --------------------------------------
const ev2 = await ai(() => one(`insert into public.project_events(project_id,event_type,title,description,start_at,date_precision) values($1,'milestone','Pour slab','First','2026-07-01T00:00:00Z','day') returning id`, [P]));
await ai(() => q(`update public.project_events set title='Pour garage slab', start_at='2026-07-03T00:00:00Z', description='Second' where id=$1`, [ev2]), 'spreadsheet');
assert.equal((await row('project_events', ev2)).confidence_scores.start.s, 6);
await person(() => q(`update public.project_events set title='Pour back slab' where id=$1`, [ev2]));
l = await last(ev2); assert.equal(l.kind, 'project_events.update'); assert.match(l.detail, /start at/);
await undoAutomation(owner, l.id);
let r = await row('project_events', ev2);
assert.equal(r.start_at.toISOString().slice(0, 10), '2026-07-01'); assert.equal(r.description, 'First');
assert.equal(r.title, 'Pour back slab', 'what a person changed since is kept');
assert.equal(r.confidence_scores.start?.s ?? r.confidence_scores['*'].s, 1, 'the score it replaced is back');
assert.equal(r.confidence_scores.title.s, 9);
// Nothing left to undo is said, not silently done.
await ai(() => q(`update public.project_events set description='Third' where id=$1`, [ev2]), 'spreadsheet');
await person(() => q(`update public.project_events set description='Mine' where id=$1`, [ev2]));
await refused(async () => undoAutomation(owner, (await last(ev2)).id), /changed since/, 'nothing left');
// A blocked update is reported too.
const ev3 = await ai(() => one(`insert into public.project_events(project_id,event_type,title) values($1,'milestone','Roof') returning id`, [P]));
await ai(() => q(`update public.project_events set title='Roof dry-in' where id=$1`, [ev3]), 'spreadsheet');
await refused(async () => undoAutomation(viewer, (await last(ev3)).id), /do not have access/, 'a viewer cannot undo an update');

// 5. Undo a delete -----------------------------------------------------------------------------------------------------
await ai(() => q('delete from public.project_events where id=$1', [ev3]));
await undoAutomation(owner, (await last(ev3)).id);
r = await row('project_events', ev3); assert.equal(r.title, 'Roof dry-in'); assert.equal(r.confidence_scores.title.s, 6, 'with its scores');
// Links, too, and a whole batch at once.
await db.exec(`select set_config('buildpath.batch','00000000-0000-4000-8000-0000000000e1',false)`);
const rel = await ai(() => one(`insert into public.relationships(project_id,from_type,from_id,relationship_type,to_type,to_id) values($1,'project_event',$2,'impacts','project_event',$3) returning id`, [P, ev2, ev3]));
const doc = await one(`insert into public.evidence(project_id,evidence_type,title,created_by) values($1,'permit','Permit',$2) returning id`, [P, OWNER]);
await ai(() => q(`insert into public.evidence_links(evidence_id,entity_type,entity_id) values($1,'project_event',$2)`, [doc, ev2]));
await db.exec(`select set_config('buildpath.batch','',false)`);
assert.deepEqual(await undoAutomation(owner, (await last(rel)).id, {batch: true}), {undone: 2, kept: 0, reason: null});
assert.equal(await one('select count(*)::int from public.evidence_links'), 0); assert.equal(await row('relationships', rel), undefined);
const rel2 = await ai(() => one(`insert into public.relationships(project_id,from_type,from_id,relationship_type,to_type,to_id) values($1,'project_event',$2,'impacts','project_event',$3) returning id`, [P, ev2, ev3]));
await ai(() => q('delete from public.relationships where id=$1', [rel2]));
await undoAutomation(owner, (await last(rel2)).id);
assert.ok((await row('relationships', rel2)).from_record_id, 'a restored link is linked to its records again');

// 6. Sent, finalized and accepted work is not undone -------------------------------------------------------------------
const co = await ai(() => one(`insert into public.change_orders(project_id,number,title,amount,ai_generated) values($1,1,'Outlets',900,true) returning id`, [P]));
assert.equal((await last(co)).needs, 'view_costs');
assert.equal((await recentAutomation(viewer, P)).some(x => x.record_id === co), false, 'a viewer does not see money changes');
assert.equal((await recentAutomation(fin, P)).some(x => x.record_id === co), true);
await refused(async () => undoAutomation(fin, (await last(co)).id), /do not have access/, 'finance can read but not undo');
assert.ok(await row('change_orders', co), 'the change order is still there');
await person(() => q(`update public.change_orders set status='approved' where id=$1`, [co]));
await refused(async () => undoAutomation(owner, (await last(co)).id), /already acted/, 'an approved change order is not deleted');
const job = await one(`insert into public.ingestion_jobs(project_id,evidence_id,storage_path,file_name,mime_type,status,created_by) values($1,$2,'x','x.pdf','application/pdf','processing',$3) returning id`, [P, doc, OWNER]);
const cand = await ai(() => one(`insert into public.extraction_candidates(project_id,job_id,candidate_type,proposed_value) values($1,$2,'document_fact','{"title":"Permit issued"}') returning id`, [P, job]));
assert.equal((await last(cand)).title, 'Permit issued');
await undoAutomation(owner, (await last(cand)).id);
const ck = feedbackKeyFor('extraction_candidates', {candidate_type: 'document_fact', proposed_value: {title: 'permit issued'}});
assert.ok((await rejectedKeys(owner, P, 'extraction_candidates', [ck])).has(ck));
assert.equal((await rejectedKeys(viewer, P, 'extraction_candidates', [ck])).size, 0); assert.equal((await rejectedKeys(other, P, 'extraction_candidates', [ck])).size, 0);
// A lock holds back an Undo and says so.
const co2 = await person(() => one(`insert into public.change_orders(project_id,number,title,amount) values($1,2,'Paint',null) returning id`, [P]));
await ai(() => q(`update public.change_orders set amount=500 where id=$1`, [co2]), 'spreadsheet');
assert.equal(Number((await row('change_orders', co2)).amount), 500);
await as({user: OWNER, rls: true}, () => q(`insert into public.locked_fields(source_table,source_id,field) values('change_orders',$1,'amount')`, [co2]));
await refused(async () => undoAutomation(owner, (await last(co2)).id), /This is locked/, 'a lock holds back an Undo');

// 7. The same keys in both languages -----------------------------------------------------------------------------------
for (const [t, x] of [['project_events', {title: ' A b', start_at: '2026-01-02T00:00:00+00:00'}], ['project_events', {}], ['extraction_candidates', {candidate_key: 'k', proposed_value: {name: 'N '}}],
  ['extraction_candidates', {candidate_type: 't', proposed_value: {title: '', summary: 'S'}}], ['relationships', {from_type: 'a', from_id: 'b', relationship_type: 'c', to_type: 'd', to_id: 'e'}],
  ['evidence_links', {evidence_id: 'a', entity_type: 'b', entity_id: 'c', relationship: 'd'}], ['change_orders', {title: 'x'}]])
  assert.equal(await one('select private.automation_feedback_key($1,$2::jsonb)', [t, JSON.stringify(x)]), feedbackKeyFor(t, x), t + JSON.stringify(x));
for (const t of DISAGREEMENT_TABLES) {
  const db2 = {};
  for (const c of await q(`select column_name c, private.confidence_field_key($1,column_name) k from information_schema.columns where table_schema='public' and table_name=$1`, [t])) if (c.k) (db2[c.k] ||= []).push(c.c);
  const ts = scoredFields(t); for (const o of [db2, ts]) for (const k of Object.keys(o)) o[k] = [...o[k]].sort();
  assert.deepEqual(ts, db2, t + ' fields match the database');
}

// 8. Field history, corrections and disagreements -----------------------------------------------------------------------
const ev4 = await ai(() => one(`insert into public.project_events(project_id,event_type,title,start_at,date_precision) values($1,'milestone','Drywall','2026-08-14T00:00:00Z','day') returning id`, [P]), 'document:' + doc);
assert.equal((await q(`select document_id from public.record_fact_history where source_id=$1 and field='*'`, [ev4]))[0].document_id, doc, 'the document it came from');
await person(() => q(`update public.project_events set start_at='2026-08-21T00:00:00Z' where id=$1`, [ev4]));
const h = (await q(`select * from public.record_fact_history where source_id=$1 and field='start'`, [ev4]))[0];
assert.equal(h.via, 'person'); assert.equal(h.before_score, 6); assert.equal(h.after_score, 9); assert.equal(h.changed_by, OWNER); assert.match(h.before_value.start_at, /2026-08-14/);
assert.equal((await owner.from('automation_feedback').select('id').eq('kind', 'correction:project_events.start')).data.length, 1, 'a correction is remembered');
assert.equal((await fakeClient(db, OTHER).from('record_fact_history').select('id').eq('source_id', ev4)).data.length, 0);
await ai(() => q(`update public.project_events set start_at='2026-08-14T00:00:00Z' where id=$1`, [ev4]), 'email');
r = await row('project_events', ev4); assert.equal(r.start_at.toISOString().slice(0, 10), '2026-08-21', 'a person\'s date stays');
const before = (await logs(ev4)).length; assert.equal(before, 1, 'a refused write is not logged as a change');
const open = async () => { const d = (await owner.from('fact_disagreements').select('*').eq('source_id', ev4)).data[0]; const now = (await owner.from('project_events').select('*').eq('id', ev4)).data[0]; return [d, openDisagreement(now, d)]; };
let [d, o] = await open();
assert.equal(o.source, 'email'); assert.match(disagreementPatch('project_events', 'start', d.incoming_value).start_at, /2026-08-14/);
assert.equal((await viewer.from('fact_disagreements').select('id')).data.length, 1);
assert.equal((await viewer.from('fact_disagreements').update({dismissed_at: new Date().toISOString()}).eq('id', d.id).select('id')).data.length, 0, 'a viewer cannot answer');
assert.ok((await owner.from('fact_disagreements').update({incoming_value: {start_at: '2030-01-01'}}).eq('id', d.id)).error, 'nobody rewrites what was found');
assert.equal((await owner.from('fact_disagreements').update({dismissed_at: '2020-01-01T00:00:00Z', dismissed_value: d.incoming_value}).eq('id', d.id).select('id')).data.length, 1);
[d, o] = await open(); assert.equal(o, null, 'answered'); assert.equal(d.dismissed_by, OWNER); assert.ok(d.dismissed_at > '2026', 'stamped by the database');
await ai(() => q(`update public.project_events set start_at='2026-08-16T00:00:00Z' where id=$1`, [ev4]), 'email');
[, o] = await open(); assert.ok(o, 'a new value asks again');
assert.equal(openDisagreement({...(await row('project_events', ev4))}, d, ['start_at']), null, 'not while locked');

// 8b. Access gaps closed in *_core_access_fixes.sql.
const co3 = await ai(() => one(`insert into public.change_orders(project_id,number,title,amount,ai_generated) values($1,3,'Tile',100,true) returning id`, [P]));
await person(() => q('update public.change_orders set amount=4200 where id=$1', [co3]));
const price = c => c.from('automation_feedback').select('id').eq('kind', 'correction:change_orders.amount');
assert.equal((await price(owner)).data.length, 1); assert.equal((await price(fin)).data.length, 1);
assert.equal((await price(viewer)).data.length, 0, 'prices stay with people who may see costs');
for (const c of [viewer, owner]) assert.ok((await c.from('automation_feedback').insert({project_id: P, kind: 'extraction_candidates', subject_key: 'x', decision: 'rejected'})).error, 'nobody writes a rejection by hand');
const own = await as({user: VIEWER, writer: 'ai_draft'}, () => one(`insert into public.project_events(project_id,event_type,title) values($1,'milestone','Viewer tagged') returning id`, [P]).catch(() => null));
if (own) assert.equal((await viewer.from('automation_log').update({undone_at: new Date().toISOString()}).eq('record_id', own).select('id')).data.length, 0, 'even on their own entry, undoing needs edit access');
const inj = await ai(() => one(`insert into public.project_events(project_id,event_type,title) values($1,'work injury','Fall from ladder') returning id`, [P]));
await ai(() => q(`update public.project_events set event_type='note', title='Note' where id=$1`, [inj]), 'spreadsheet');
assert.equal((await recentAutomation(viewer, P)).some(x => x.record_id === inj), false, 'not even once it is no longer a safety event'); assert.equal((await recentAutomation(owner, P)).filter(x => x.record_id === inj).length, 2);
// A batch never reaches another job, even with the same id.
const P3 = await one(`insert into public.projects(organization_id,name,created_by) values($1,'Second job',$2) returning id`, [ORG, OWNER]);
await db.exec(`select set_config('buildpath.batch','00000000-0000-4000-8000-0000000000e2',false)`);
const a1 = await ai(() => one(`insert into public.project_events(project_id,event_type,title) values($1,'milestone','A') returning id`, [P]));
const b1 = await ai(() => one(`insert into public.project_events(project_id,event_type,title) values($1,'milestone','B') returning id`, [P3]));
await db.exec(`select set_config('buildpath.batch','',false), set_config('request.headers','{"x-buildpath-batch":"00000000-0000-4000-8000-0000000000e2"}',false)`);
const c1 = await ai(() => one(`insert into public.project_events(project_id,event_type,title) values($1,'milestone','C') returning id`, [P]));
await db.exec(`select set_config('request.headers','',false)`);
assert.notEqual((await last(c1)).batch_id, (await last(a1)).batch_id, 'a browser cannot pick the batch');
assert.equal((await undoAutomation(owner, (await last(a1)).id, {batch: true})).undone, 1); assert.ok(await row('project_events', b1)); assert.ok(await row('project_events', c1));
// Vendor profiles under a locked company.
const lc = await person(() => one(`insert into public.companies(organization_id,name) values($1,'Locked Co') returning id`, [ORG]));
const vp = await person(() => one(`insert into public.vendor_profiles(organization_id,company_id,legal_name,ein) values($1,$2,'Locked Co LLC','00-0000000') returning id`, [ORG, lc]));
await as({user: OWNER, rls: true}, () => q(`insert into public.locked_fields(source_table,source_id,field) values('companies',$1,'tax_id')`, [lc]));
await refused(() => person(() => q('update public.vendor_profiles set company_id=null where id=$1', [vp])), /This is locked/, 'detach');
await refused(() => person(() => q('delete from public.vendor_profiles where id=$1', [vp])), /This is locked/, 'delete');
await ai(() => q('update public.vendor_profiles set company_id=null, contact_name=$2 where id=$1', [vp, 'New']), 'spreadsheet');
assert.deepEqual([(await row('vendor_profiles', vp)).company_id, (await row('vendor_profiles', vp)).contact_name], [lc, 'New']);
const loose = await person(() => one(`insert into public.vendor_profiles(organization_id,legal_name) values($1,'Loose') returning id`, [ORG]));
await refused(() => person(() => q('update public.vendor_profiles set company_id=$2 where id=$1', [loose, lc])), /This is locked/, 'attach');
await ai(() => q(`update public.vendor_profiles set ein='11-1111111' where id=$1`, [vp]), 'spreadsheet');
assert.equal((await owner.from('lock_findings').select('id').eq('source_id', lc)).data.length, 1);
assert.match(await one(`select qual from pg_policies where policyname='managers read lock findings'`), /manage_vendors/);

// 9. Deleting a record or a whole job leaves nothing stuck, even from an automatic writer ---------------------------------
await q('delete from public.project_events where id=$1', [ev4]);
for (const t of ['record_fact_history', 'record_fact_evidence', 'fact_disagreements']) assert.equal(await one(`select count(*)::int from public.${t} where source_id=$1`, [ev4]), 0, t);
const comp = await ai(() => one(`insert into public.companies(organization_id,name) values($1,'ABC') returning id`, [ORG]));
await ai(() => q(`insert into public.people(organization_id,first_name,company_id) values($1,'Dana',$2)`, [ORG, comp]));
assert.equal((await last(comp)).organization_id, ORG);
await as({writer: 'nightly_ai'}, () => q('delete from public.projects where id=$1', [P]));
assert.equal(await one('select count(*)::int from public.automation_log where project_id=$1', [P]), 0);
await as({writer: 'nightly_ai'}, () => q('delete from public.organizations where id=$1', [ORG]));
assert.equal(await one('select count(*)::int from public.automation_log'), 0);

// 10. Undo steps are checked before they run.
for (const bad of [[{op: 'delete', table: 'projects', match: {id: 'x'}}], [{op: 'delete', table: 'people', match: {}}], [{op: 'rpc', fn: 'anything'}], [{op: 'update', table: 'people', match: {id: 'x'}, set: {id: 'y'}}], [{op: 'delete', table: 'people', match: {'id;drop': 1}}], [{op: 'delete', table: 'people', match: {id: 'x'}, only_if: 'x'}]]) assert.equal(validUndoSteps(bad), false, JSON.stringify(bad));
console.log('automation: passed');
await db.close();
