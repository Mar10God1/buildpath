// Core Phase 2 in the database (supabase/migrations/*_core_records_and_locks.sql): the records index stays in step
// with the domain tables, links carry records ids and `generated`, and nothing changes a locked field.
// Throwaway PGlite with every migration loaded; never connects to Supabase.
import assert from 'node:assert/strict';
import {fullSchemaDb} from './helpers/full-schema-db.mjs';
import {LOCKABLE, lockPaths, lockedColumns, RECORD_SOURCES} from '../lib/core/field-locks.ts';
import {RECORD_KINDS, entityTypeFor, sourceTableFor} from '../lib/core/records.ts';

const db = await fullSchemaDb();
const q = async (sql, args = []) => (await db.query(sql, args)).rows;
const one = async (sql, args = []) => Object.values((await db.query(sql, args)).rows[0] ?? {})[0];

const [OWNER, VIEWER, CREW, OTHER] = ['c1', 'c2', 'c3', 'c4'].map(x => '00000000-0000-4000-8000-0000000000' + x);
const ORG = '00000000-0000-4000-8000-0000000000a1', PROJECT = '00000000-0000-4000-8000-0000000000b1';
const ORG2 = '00000000-0000-4000-8000-0000000000a2', PROJECT2 = '00000000-0000-4000-8000-0000000000b2';
await db.exec(`
insert into auth.users(id,email) values('${OWNER}','owner@example.invalid'),('${VIEWER}','viewer@example.invalid'),('${CREW}','crew@example.invalid'),('${OTHER}','other@example.invalid');
insert into public.organizations(id,name,created_by) values('${ORG}','Example Builders','${OWNER}'),('${ORG2}','Other Builders','${OTHER}');
insert into public.organization_members(organization_id,user_id,role) values('${ORG}','${OWNER}','owner'),('${ORG}','${VIEWER}','viewer'),('${ORG2}','${OTHER}','owner');
insert into public.projects(id,organization_id,name,created_by,original_budget,baseline_start,address,city,state)
  values('${PROJECT}','${ORG}','Example Remodel','${OWNER}',250000,'2026-06-01','12 Main St','Round Rock','TX'),
        ('${PROJECT2}','${ORG2}','Other Job','${OTHER}',1,null,null,null,null);
insert into public.project_field_contributors(project_id,user_id) values('${PROJECT}','${CREW}');`);

// who: {user} a signed-in person (with row level security when `rls`); {writer} an automatic writer; {} the service role.
const as = async (who, fn) => {
  await db.exec(`select set_config('request.jwt.claim.sub','${who.user ?? ''}',false), set_config('buildpath.writer','${who.writer ?? ''}',false), set_config('buildpath.undo','${who.undo ? 'on' : ''}',false)`);
  if (who.rls) await db.exec('set role authenticated');
  try { return await fn(); }
  finally { await db.exec(`reset role; select set_config('request.jwt.claim.sub','',false), set_config('buildpath.writer','',false), set_config('buildpath.undo','',false)`); }
};
const owner = {user: OWNER}, ownerRls = {user: OWNER, rls: true}, viewerRls = {user: VIEWER, rls: true}, otherRls = {user: OTHER, rls: true}, service = {};
const w = (writer, user = OWNER) => ({writer, user});
const refused = async (fn, pattern, message) => { await assert.rejects(fn, e => pattern.test(String(e.message)), message); };
const record = async (table, id) => (await q('select * from public.records where source_table=$1 and source_id=$2', [table, id]))[0];

// ---- 1. The index stays in step ----------------------------------------------------------------------------------
const ev = await as(owner, () => one(`insert into public.project_events(project_id,event_type,title,start_at,date_precision) values($1,'milestone','Framing inspection','2026-06-12T15:00:00Z','day') returning id`, [PROJECT]));
let r = await record('project_events', ev);
assert.equal(r.kind, 'event'); assert.equal(r.project_id, PROJECT); assert.equal(r.organization_id, null);
assert.equal(r.title, 'Framing inspection'); assert.equal(r.date_precision, 'day'); assert.equal(r.visibility, 'standard');
assert.equal(r.confidence_scores['*'].s, 9, 'the index carries the record\'s scores');
await as(owner, () => q(`update public.project_events set title='Final inspection', event_type='safety_incident' where id=$1`, [ev]));
r = await record('project_events', ev);
assert.equal(r.title, 'Final inspection'); assert.equal(r.visibility, 'safety', 'a safety event is marked in the index');
const firstId = r.id;

const act = await one(`insert into public.project_activities(project_id,name,planned_start,planned_finish) values($1,'Framing','2026-06-01','2026-06-20') returning id`, [PROJECT]);
const co = await as(owner, () => one(`insert into public.change_orders(project_id,number,title,amount,line_items) values($1,1,'Add two outlets',900,'[{"description":"Outlet","amount":450}]') returning id`, [PROJECT]));
const log = await as(owner, () => one(`insert into public.daily_logs(project_id,log_date,summary) values($1,'2026-06-12','Framing done') returning id`, [PROJECT]));
const doc = await one(`insert into public.evidence(project_id,evidence_type,title,created_by) values($1,'permit','Building permit',$2) returning id`, [PROJECT, OWNER]);
const company = await as(owner, () => one(`insert into public.companies(organization_id,name,company_type) values($1,'ABC Electric','subcontractor') returning id`, [ORG]));
const person = await as(owner, () => one(`insert into public.people(organization_id,first_name,last_name,company_id) values($1,'Dana','Reyes',$2) returning id`, [ORG, company]));
const kinds = Object.fromEntries((await q(`select source_table, kind, title, project_id, organization_id from public.records`)).map(x => [x.source_table, x]));
assert.deepEqual(Object.keys(kinds).sort(), [...RECORD_SOURCES].sort(), 'one index row per kind of record');
for (const t of RECORD_SOURCES) { assert.equal(kinds[t].kind, RECORD_KINDS[t], t); assert.equal(sourceTableFor(entityTypeFor(t)), t); assert.equal(await one('select private.record_source_table(private.record_entity_type($1))', [t]), t); }
assert.equal(kinds.change_orders.title, 'Change order 1: Add two outlets');
assert.equal(kinds.people.title, 'Dana Reyes'); assert.equal(kinds.people.organization_id, ORG); assert.equal(kinds.people.project_id, null);
assert.equal(kinds.evidence.title, 'Building permit'); assert.equal(kinds.daily_logs.title, 'Daily log 2026-06-12');
assert.equal((await record('project_events', ev)).id, firstId, 'an update keeps the same index row');

// The index is read under the record's own access rule, and written by nobody.
const visible = who => as(who, async () => (await q('select kind from public.records order by kind')).map(x => x.kind));
assert.deepEqual(await visible(ownerRls), ['activity', 'change_order', 'company', 'daily_log', 'document', 'event', 'person']);
assert.deepEqual(await visible(viewerRls), ['activity'], 'a viewer sees the schedule, not costs, field logs, documents, contacts or safety events');
assert.deepEqual(await visible(otherRls), [], 'another company sees nothing');
await refused(() => as(ownerRls, () => q(`update public.records set title='x'`)), /permission denied/, 'no one updates the index directly');
await refused(() => as(ownerRls, () => q(`delete from public.records`)), /permission denied/, 'no one deletes from the index directly');

// ---- 2. Links carry records ids and `generated` --------------------------------------------------------------------
const rid = async (table, id) => (await record(table, id)).id;
const rel = await as(owner, () => one(`insert into public.relationships(project_id,from_type,from_id,relationship_type,to_type,to_id) values($1,'project_event',$2,'impacts','project_activity',$3) returning id`, [PROJECT, ev, act]));
let link = (await q('select * from public.relationships where id=$1', [rel]))[0];
assert.equal(link.from_record_id, await rid('project_events', ev)); assert.equal(link.to_record_id, await rid('project_activities', act));
assert.equal(link.generated, false, 'a person\'s link is not generated');
// Written by records id alone: the type and id columns are filled to match.
const coRec = await rid('change_orders', co), evRec = await rid('project_events', ev), docRec = await rid('evidence', doc);
const rel2 = await as(w('ai_draft'), () => one(`insert into public.relationships(project_id,from_record_id,relationship_type,to_record_id) values($1,$2,'supports',$3) returning id`, [PROJECT, coRec, evRec]));
link = (await q('select * from public.relationships where id=$1', [rel2]))[0];
assert.deepEqual([link.from_type, link.from_id, link.to_type, link.to_id], ['change_order', co, 'project_event', ev]);
assert.equal(link.generated, true, 'an automatic writer\'s link is marked generated');
await as(w('ai_draft'), () => q(`insert into public.evidence_links(evidence_id,entity_type,entity_id) values($1,'project_event',$2)`, [doc, ev]));
await as(owner, () => q(`insert into public.evidence_links(evidence_id,record_id,relationship) values($1,$2,'references')`, [doc, coRec]));
const el = await q('select entity_type, entity_id, record_id, evidence_record_id, generated from public.evidence_links order by entity_type');
assert.deepEqual(el.map(x => [x.entity_type, x.entity_id, x.generated]), [['change_order', co, false], ['project_event', ev, true]]);
assert.equal(el[1].record_id, evRec); assert.equal(el[0].evidence_record_id, docRec);
// A type the index does not hold keeps working, with no records id.
await q(`insert into public.evidence_links(evidence_id,entity_type,entity_id) values($1,'consultation_workstream_milestone',gen_random_uuid())`, [doc]);
assert.equal(await one(`select record_id from public.evidence_links where entity_type='consultation_workstream_milestone'`), null);
// Deleting a record removes its index row; links keep their own columns and lose only the records id.
await q('delete from public.project_activities where id=$1', [act]);
assert.equal(await record('project_activities', act), undefined);
link = (await q('select to_id, to_record_id from public.relationships where id=$1', [rel]))[0];
assert.deepEqual(link, {to_id: act, to_record_id: null});

// ---- 3. Locked fields ----------------------------------------------------------------------------------------------
// The TypeScript list and the database list are the same list.
for (const [table, fields] of Object.entries(LOCKABLE)) for (const f of Object.keys(fields))
  assert.deepEqual(await one('select private.lock_paths($1,$2)', [table, f]), lockPaths(table, f), `${table}.${f}`);
assert.deepEqual(await one(`select private.lock_paths('vendor_profiles','tax_id')`), lockPaths('vendor_profiles', 'tax_id'));
assert.deepEqual([...lockedColumns('change_orders', ['scope', 'amount'])].sort(), ['amount', 'description', 'line_items', 'title']);

const lock = (who, table, id, field) => as(who, () => q('insert into public.locked_fields(source_table,source_id,field) values($1,$2,$3)', [table, id, field]));
const unlock = (who, table, id, field) => as(who, () => q('delete from public.locked_fields where source_table=$1 and source_id=$2 and field=$3 returning id', [table, id, field]));
// Locking needs manage_project, on the record's own job; the scope comes from the record, not the caller.
await refused(() => lock(viewerRls, 'change_orders', co, 'amount'), /row-level security/, 'a viewer cannot lock');
await refused(() => lock(otherRls, 'projects', PROJECT, 'contract_value'), /row-level security/, 'another company cannot lock');
await refused(() => as(otherRls, () => q('insert into public.locked_fields(source_table,source_id,field,project_id) values($1,$2,$3,$4)', ['projects', PROJECT, 'contract_value', PROJECT2])), /row-level security/, 'a claimed scope is ignored');
await refused(() => lock(ownerRls, 'change_orders', co, 'status'), /cannot be locked/);
await refused(() => lock(ownerRls, 'daily_logs', log, 'summary'), /cannot be locked/);
await lock(ownerRls, 'change_orders', co, 'amount'); await lock(ownerRls, 'change_orders', co, 'scope');
await lock(ownerRls, 'projects', PROJECT, 'contract_value'); await lock(ownerRls, 'projects', PROJECT, 'address');
await lock(ownerRls, 'companies', company, 'legal_name'); await lock(ownerRls, 'companies', company, 'tax_id');
const lk = (await q(`select project_id, organization_id, locked_by from public.locked_fields where source_table='companies' limit 1`))[0];
assert.deepEqual(lk, {project_id: null, organization_id: ORG, locked_by: OWNER});
assert.equal(await as(viewerRls, () => one('select count(*)::int from public.locked_fields where project_id is not null')), 4, 'the team can see what is locked');
assert.equal(await as(otherRls, () => one('select count(*)::int from public.locked_fields')), 0);
assert.equal(await one(`select public.fact_confidence('change_orders',$1,'amount')`, [co]), 10, 'a locked fact reads as 10');
assert.equal(await one(`select public.fact_confidence('change_orders',$1,'title')`, [co]), 10, 'scope covers the title');
assert.equal(await one(`select public.fact_confidence('change_orders',$1,'reason')`, [co]), 9);

// THE test: an automatic write cannot change a locked field, whatever it claims to be. The rest of its write lands.
const coRow = async () => (await q('select title, description, amount::text, reason, line_items from public.change_orders where id=$1', [co]))[0];
for (const who of [w('ai_draft'), w('signed_change_order'), w('quickbooks;10'), {writer: 'spreadsheet'}, service, {undo: true, user: OWNER}]) {
  await as(who, () => q(`update public.change_orders set amount=amount+1000, title='Changed by a machine', line_items='[]', reason=coalesce(reason,'')||'x' where id=$1`, [co]));
  const now = await coRow();
  assert.deepEqual([now.title, now.amount, now.line_items], ['Add two outlets', '900.00', [{description: 'Outlet', amount: 450}]], 'locked: ' + JSON.stringify(who));
}
assert.ok((await coRow()).reason.length >= 1, 'the unlocked part of the same write went through');
await as(w('ai_draft'), () => q(`update public.projects set original_budget=1, address='1 Wrong Way', city='Nowhere', status='active' where id=$1`, [PROJECT]));
assert.deepEqual((await q('select original_budget::text, address, city, state, status from public.projects where id=$1', [PROJECT]))[0],
  {original_budget: '250000.00', address: '12 Main St', city: 'Round Rock', state: 'TX', status: 'active'});
await as(w('spreadsheet'), () => q(`update public.companies set name='ABC Electrical LLC', company_type='vendor' where id=$1`, [company]));
// (The type stays too, for a different reason: the team typed it, and the confidence gate keeps a 9 over an import's 6.)
assert.deepEqual((await q('select name, company_type from public.companies where id=$1', [company]))[0], {name: 'ABC Electric', company_type: 'subcontractor'});
// A company's lock also covers its vendor profile.
const vp = await one(`insert into public.vendor_profiles(organization_id,company_id,legal_name,ein,tax_classification) values($1,$2,'ABC Electric LLC','12-3456789','llc') returning id`, [ORG, company]);
await as(w('document'), () => q(`update public.vendor_profiles set legal_name='Wrong Name', ein='00-0000000', tax_classification='c_corp', contact_name='Dana' where id=$1`, [vp]));
assert.deepEqual((await q('select legal_name, ein, tax_classification, contact_name from public.vendor_profiles where id=$1', [vp]))[0],
  {legal_name: 'ABC Electric LLC', ein: '12-3456789', tax_classification: 'llc', contact_name: 'Dana'});

// What was refused is kept, one row per lock, newest value, for a manager to look at.
const findings = await q('select source_table, field, locked_value, found_value, found_source from public.lock_findings order by source_table, field');
assert.deepEqual(findings.map(f => f.source_table + '.' + f.field), ['change_orders.amount', 'change_orders.scope', 'companies.legal_name', 'companies.tax_id', 'projects.address', 'projects.contract_value']);
assert.deepEqual(findings[4].locked_value, {address: '12 Main St', city: 'Round Rock'}); assert.deepEqual(findings[4].found_value, {address: '1 Wrong Way', city: 'Nowhere'});
assert.equal(findings[4].found_source, 'ai_draft'); assert.equal(findings[0].found_source, 'undo');
assert.equal(await as(viewerRls, () => one('select count(*)::int from public.lock_findings')), 0, 'findings are for managers');
assert.equal(await as(ownerRls, () => one('select count(*)::int from public.lock_findings')), 6);

// A person is told, and nothing is saved; saving the same value again is fine.
await refused(() => as(owner, () => q(`update public.change_orders set amount=950, reason='typed' where id=$1`, [co])), /locked \(amount\)/, 'a person must unlock first');
assert.notEqual((await coRow()).reason, 'typed', 'the refused save changed nothing');
await as(owner, () => q(`update public.change_orders set amount=900, title='Add two outlets', reason='typed' where id=$1`, [co]));
assert.equal((await coRow()).reason, 'typed');
await refused(() => as(owner, () => q(`update public.projects set city='Austin' where id=$1`, [PROJECT])), /locked \(address\)/);

// Unlocking needs manage_project; then the field can change again and its finding is gone.
assert.equal((await unlock(viewerRls, 'change_orders', co, 'amount')).length, 0, 'a viewer cannot unlock');
assert.equal((await unlock(ownerRls, 'change_orders', co, 'amount')).length, 1);
assert.equal(await one(`select count(*)::int from public.lock_findings where source_table='change_orders' and field='amount'`), 0);
await as(owner, () => q(`update public.change_orders set amount=950 where id=$1`, [co]));
assert.equal((await coRow()).amount, '950.00');
assert.equal((await coRow()).title, 'Add two outlets', 'scope is still locked');
await refused(() => as(owner, () => q(`update public.change_orders set title='New title' where id=$1`, [co])), /locked \(scope\)/);

// A deleted record takes its locks with it.
await q('delete from public.change_orders where id=$1', [co]);
assert.equal(await one(`select count(*)::int from public.locked_fields where source_table='change_orders'`), 0);
assert.equal(await one(`select count(*)::int from public.lock_findings where source_table='change_orders'`), 0);
assert.equal(await record('change_orders', co), undefined);

await db.close();
console.log('records and locks: index, links and locked fields verified');
