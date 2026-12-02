// Vendor profiles stay inside their company, and a real invited vendor can onboard (*_vendor_profile_access.sql).
import assert from 'node:assert/strict';
import {fullSchemaDb} from './helpers/full-schema-db.mjs';
const db = await fullSchemaDb();
const id = x => '00000000-0000-4000-8000-0000000000' + x;
const [A, B, V] = ['c1', 'c2', 'c3'].map(id), [OA, OB, PA, PB, VA, VB, TA, TB, I] = ['a1', 'a2', 'b1', 'b2', 'd1', 'd2', 'e1', 'e2', 'f1'].map(id);
await db.exec(`insert into auth.users(id,email) values('${A}','a@example.invalid'),('${B}','b@example.invalid'),('${V}','v@example.invalid');
insert into public.organizations(id,name,created_by) values('${OA}','A','${A}'),('${OB}','B','${B}');
insert into public.organization_members(organization_id,user_id,role) values('${OA}','${A}','owner'),('${OB}','${B}','owner');
insert into public.projects(id,organization_id,name,created_by) values('${PA}','${OA}','A','${A}'),('${PB}','${OB}','B','${B}');
insert into public.vendor_profiles(id,organization_id,legal_name,ein,notes) values('${VA}','${OA}','Vendor A','00-0000001','private'),('${VB}','${OB}','Vendor B','00-0000002','private');
insert into public.vendor_requirement_templates(id,organization_id,name) values('${TA}','${OA}','T'),('${TB}','${OB}','T');`);
const as = async (uid, email, sql, args = []) => {
  await db.exec(`select set_config('request.jwt.claim.sub','${uid}',false), set_config('request.jwt.claims','${JSON.stringify({sub: uid, email, role: 'authenticated'})}',false); set role authenticated`);
  try { return (await db.query(sql, args)).rows; } finally { await db.exec(`reset role; select set_config('request.jwt.claim.sub','',false), set_config('request.jwt.claims','',false)`); }
};
const a = (s, x) => as(A, 'a@example.invalid', s, x), b = (s, x) => as(B, 'b@example.invalid', s, x), v = (s, x) => as(V, 'v@example.invalid', s, x);
const invite = (who, iid, project, vendor, template, email, status = 'sent') => who(`insert into public.vendor_invites(id,project_id,vendor_id,template_id,invited_email,invited_by,status) values($1,$2,$3,$4,$5,$6,$7)`, [iid, project, vendor, template, email, A, status]);

// The trick: an invite whose vendor_id is its own id.
await invite(a, VA, PA, VA, TA, 'a@example.invalid');
assert.deepEqual((await a('select id from public.vendor_profiles')).map(r => r.id), [VA], 'no other company\'s profiles');
assert.equal((await a(`update public.vendor_profiles set ein='x' where id=$1 returning id`, [VB])).length, 0);
// Inviting yourself to another company's vendor, or moving an invite there.
await assert.rejects(() => invite(a, id('f9'), PA, VB, TA, 'a@example.invalid'), /same company/);
await assert.rejects(() => invite(a, id('f9'), PA, VA, TB, 'a@example.invalid'), /same company/);
await assert.rejects(() => a('update public.vendor_invites set vendor_id=$1 where id=$2', [VB, VA]), /same company/);

// A real vendor's onboarding.
await invite(a, I, PA, VA, TA, 'V@example.invalid');
assert.equal((await v('select id from public.vendor_invites')).length, 1);
await v(`update public.vendor_invites set status='opened', opened_at=now() where id=$1`, [I]);
const p = (await v('select public.vendor_onboarding_profile($1) p', [I]))[0].p;
assert.equal(p.legal_name, 'Vendor A'); assert.equal('notes' in p, false, 'private notes stay private');
assert.equal((await v('select id from public.vendor_requirement_templates')).length, 1);
await v('select public.submit_vendor_onboarding($1,$2::jsonb)', [I, JSON.stringify({legal_name: 'Vendor A LLC', compliance_status: 'approved', organization_id: OB, notes: 'x'})]);
const row = (await db.query('select * from public.vendor_profiles where id=$1', [VA])).rows[0];
assert.deepEqual([row.legal_name, row.ein, row.compliance_status, row.organization_id, row.notes], ['Vendor A LLC', '00-0000001', 'submitted', OA, 'private']);
assert.equal((await v('select status from public.vendor_invites where id=$1', [I]))[0].status, 'submitted');
// What a vendor may not do.
assert.equal((await v('select id from public.vendor_profiles')).length, 0); 
assert.equal((await v(`update public.vendor_profiles set compliance_status='approved' where id=$1 returning id`, [VA])).length, 0);
await assert.rejects(() => v(`update public.vendor_invites set status='approved' where id=$1`, [I]), /project team/);
await assert.rejects(() => v(`update public.vendor_invites set vendor_id=$2 where id=$1`, [I, VB]), /project team/);
for (const who of [b, a]) { assert.equal((await who('select public.vendor_onboarding_profile($1) p', [I]))[0].p, null); await assert.rejects(() => who(`select public.submit_vendor_onboarding($1,'{}')`, [I]), /not open/); }
await a(`update public.vendor_invites set status='approved' where id=$1`, [I]);
await assert.rejects(() => v(`select public.submit_vendor_onboarding($1,'{"ein":"9"}')`, [I]), /not open/);
assert.ok((await v('select public.vendor_onboarding_profile($1) p', [I]))[0].p, 'an approved vendor can still look');
await a(`update public.vendor_invites set status='revoked' where id=$1`, [I]);
assert.equal((await v('select public.vendor_onboarding_profile($1) p', [I]))[0].p, null);
console.log('vendor access: passed'); await db.close();
