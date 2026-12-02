// Ported from LifePath scripts/schema-snapshot.mjs @ f664ba8
// Builds the database the repo's migrations describe (supabase/migrations, in order) in a throwaway in-memory
// database (PGlite, never Supabase) and prints the same schema snapshot that scripts/schema-snapshot.sql gives on a
// live database, so the two can be compared line by line. See docs/database-workflow.md.
//   node scripts/schema-snapshot.mjs > repo.tsv
//   node scripts/schema-snapshot.mjs --diff live.tsv     (live.tsv: the snapshot column from the live query)
//   node scripts/schema-snapshot.mjs --skip <version,…> --diff staging.tsv   (a database some migrations behind)
import fs from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {pgcrypto} from '@electric-sql/pglite/contrib/pgcrypto';
import {uuid_ossp} from '@electric-sql/pglite/contrib/uuid_ossp';

const dir='supabase/migrations';
// --skip 20261212093000,20261213101500 leaves those migrations out, to rebuild a database that is behind (staging, say).
const skipAt=process.argv.indexOf('--skip'),skip=new Set(skipAt<0?[]:process.argv[skipAt+1].split(','));
const files=fs.readdirSync(dir).filter(f=>f.endsWith('.sql')&&!skip.has(f.slice(0,14))).sort();
const db=new PGlite({extensions:{pgcrypto,uuid_ossp}});
// What a new Supabase project already has before any migration runs (the same stand-in as tests/baseline.integration.mjs).
await db.exec(fs.readFileSync('tests/db/supabase-stub.sql','utf8'));

const local = sql => sql.replace(/create extension if not exists (pg_cron|"pg_stat_statements")[^;]*;/gi, '');
for(const f of files){
 try{await db.exec(local(fs.readFileSync(`${dir}/${f}`,'utf8')));}
 catch(e){throw new Error(`${f} did not load: ${e.message}`);}
}
const sql=fs.readFileSync('scripts/schema-snapshot.sql','utf8');
const repo=(await db.query(sql)).rows[0].snapshot;
const diffWith=process.argv.indexOf('--diff');
if(diffWith<0){process.stdout.write(repo+'\n');process.exit(0);}

// Compare with a live snapshot: show what only the live database has, what only the repo has, and what differs.
const parse=text=>new Map(text.trim().split('\n').filter(Boolean).map(l=>{const [k,id,...d]=l.split('\t');return [k+'\t'+id,d.join('\t')];}));
const live=parse(fs.readFileSync(process.argv[diffWith+1],'utf8')),mine=parse(repo);
// Differences that come from the platform, not from our migrations: extensions Supabase installs and upgrades
// itself, Supabase's own storage triggers, and Postgres 17 (Supabase) vs 18 (PGlite) printing the same CHECK
// rule with different brackets.
const PLATFORM=key=>/^extension\t/.test(key)||/^trigger\tstorage\./.test(key);
const sameCheck=(a,b)=>a.startsWith('CHECK')&&b.startsWith('CHECK')&&a.replace(/[()]/g,'')===b.replace(/[()]/g,'');
const out={onlyLive:[],onlyRepo:[],differs:[],platform:[]};
for(const [key,v] of live){
 const line=mine.has(key)?key+'\n   live: '+v+'\n   repo: '+mine.get(key):key+'\t'+v;
 if(mine.get(key)===v||mine.has(key)&&sameCheck(v,mine.get(key)))continue;
 if(PLATFORM(key))out.platform.push(line);else if(!mine.has(key))out.onlyLive.push(line);else out.differs.push(line);
}
for(const [key,v] of mine)if(!live.has(key))(PLATFORM(key)?out.platform:out.onlyRepo).push(key+'\t'+v);
for(const [name,rows] of Object.entries(out)){console.log(`\n## ${name} (${rows.length})`);for(const r of rows)console.log(r);}
