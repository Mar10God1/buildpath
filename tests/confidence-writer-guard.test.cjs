// Ported from LifePath tests/confidence-writer-guard.test.cjs @ f664ba8
// Guard for the 10-point confidence scale: every automatic writer of a scored table names its source. Server code
// (API routes and lib/) that inserts, updates or upserts a scored table must either wrap its client with
// asAutomaticWriter(), or be listed below with the reason the write is a person's own action. Browser code
// (components, pages) is a signed-in person by definition: the database gate scores it 9 (8 outside the team) and
// starts anything marked ai_generated at 1. Adding a new server-side writer without doing one of those fails here.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');

const TABLES=['project_events','change_orders','daily_logs','extraction_candidates','people','companies','relationships','evidence_links'];
const WRITE=new RegExp(`from\\(\\s*["'\`](${TABLES.join('|')})["'\`]\\s*\\)[\\s\\S]{0,400}?\\.(update|upsert|insert)\\(`);

/** Server files whose writes are a person's own action, and why. */
const PERSON={
 'app/api/communications/actions/route.ts':'the signed-in person pressed a button to turn one suggested action into a task; it is theirs once they do',
};

const walk=d=>fs.existsSync(d)?fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(d,e.name)):[path.join(d,e.name)]):[];
const files=[...walk('app/api'),...walk('lib')].filter(f=>/\.(ts|tsx)$/.test(f)&&!f.startsWith('lib/core/')&&!f.startsWith('lib/verticals/'));
const writers=files.filter(f=>WRITE.test(fs.readFileSync(f,'utf8')));
const undeclared=writers.filter(f=>!/asAutomaticWriter\(/.test(fs.readFileSync(f,'utf8'))&&!PERSON[f]);
assert.deepEqual(undeclared,[],'these server files write a scored table without naming a source (wrap the client with asAutomaticWriter, or list the file in PERSON with the reason):\n'+undeclared.join('\n'));
for(const f of Object.keys(PERSON))assert.ok(writers.includes(f),f+' is listed as a person\'s action but no longer writes a scored table; remove it from the list');
// Every source a writer names is on the scale.
const {KNOWN_SOURCES}=(()=>{const src=fs.readFileSync('lib/core/automatic-writer.ts','utf8');const m=src.match(/KNOWN_SOURCES=\[([\s\S]*?)\]/);return {KNOWN_SOURCES:[...m[1].matchAll(/"([a-z_]+)"/g)].map(x=>x[1])};})();
let named=0;
for(const f of [...walk('app'),...walk('lib'),...walk('components')].filter(f=>/\.(ts|tsx)$/.test(f)&&f!=='lib/core/automatic-writer.ts')){
 for(const m of fs.readFileSync(f,'utf8').matchAll(/asAutomaticWriter\(\s*[\w.]+\s*,\s*["'`]([^"'`]+)["'`]/g)){named++;assert.ok(KNOWN_SOURCES.includes(m[1])||m[1]==='undo',`${f} names an unknown source "${m[1]}"`);}
}
assert.ok(writers.length>=5&&named>=5,'the guard found the writers it expects');
// The server client factory registers the wrapper for library code.
assert.match(fs.readFileSync('lib/supabase/server.ts','utf8'),/import "@\/lib\/core\/automatic-writer";/);
console.log(`PASS ${writers.length} server-side writers of scored tables: ${named} name a source, ${Object.keys(PERSON).length} listed as a person's own action.`);
