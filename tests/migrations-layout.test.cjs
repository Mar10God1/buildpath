// Ported from LifePath tests/migrations-layout.test.cjs @ f664ba8
// Keeps supabase/migrations as one baseline (the whole schema, taken from the live database) followed by newer
// changes, and supabase/archive as the untouched record of the files the baseline replaced.
const fs=require('fs'),assert=require('node:assert/strict');
const pattern=/^(\d{14})_[a-z0-9_]+\.sql$/;
function check(dir){
 const files=fs.readdirSync(dir).filter(f=>f.endsWith('.sql')).sort();const versions=new Set();
 for(const f of files){
  const m=f.match(pattern);
  assert(m,`${dir}/${f}: name must be <14-digit timestamp>_<snake_case_name>.sql (e.g. 20261212093000_core_confidence_scale.sql)`);
  assert(!versions.has(m[1]),`${dir}/${f}: timestamp ${m[1]} is already used by another migration`);
  versions.add(m[1]);
  assert(fs.readFileSync(`${dir}/${f}`,'utf8').trim().length>0,`${dir}/${f} is empty`);
 }
 return files;
}
const BASELINE='20261202043500_baseline_from_live.sql';
const current=check('supabase/migrations'),archived=check('supabase/archive/old-migrations');
assert.equal(current[0],BASELINE,'the baseline is the first migration');
for(const f of current.slice(1))assert(f.slice(0,14)>BASELINE.slice(0,14),`${f}: new migrations must be newer than the baseline`);
const lastOld=archived[archived.length-1].slice(0,14);
assert(BASELINE.slice(0,14)>lastOld,'the baseline is newer than everything it replaced');
assert.equal(archived.length,8,'the 8 replaced migrations are kept in supabase/archive/old-migrations');
assert(fs.existsSync('supabase/archive/schema.sql'),'the old schema.sql is kept in supabase/archive');
const overlap=current.filter(f=>archived.includes(f));
assert.deepEqual(overlap,[],'a file is in both folders: '+overlap.join(', '));
const loose=fs.readdirSync('supabase').filter(f=>f.endsWith('.sql'));
assert.deepEqual(loose,[],'SQL files belong in supabase/migrations, not loose in supabase/: '+loose.join(', '));
console.log(`PASS baseline + ${current.length-1} newer migration(s); ${archived.length} replaced files kept in supabase/archive; no loose SQL`);
