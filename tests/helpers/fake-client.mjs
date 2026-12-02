// A small stand-in for the Supabase client over PGlite: enough of it for lib/core's server helpers, honouring row
// level security (it runs as `authenticated`) and the undo writer header. Test only.
export function fakeClient(db, user) {
  const lit = v => (v !== null && typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : v);
  class Q {
    constructor(t) { this.t = t; this.op = 'select'; this.where = []; this.cols = '*'; this.tail = ''; this.headers = {}; this.orders = []; }
    select(c = '*') { this.cols = c; this.returning = true; return this; }
    insert(v) { this.op = 'insert'; this.v = v; return this; }
    upsert(v, o) { this.op = 'upsert'; this.v = v; this.o = o; return this; }
    update(v) { this.op = 'update'; this.v = v; return this; }
    delete() { this.op = 'delete'; return this; }
    setHeader(k, v) { this.headers[k] = v; return this; }
    eq(k, v) { this.where.push([k, '=', v]); return this; }
    is(k) { this.where.push([k, 'is null']); return this; }
    in(k, v) { this.where.push([k, 'in', v]); return this; }
    lt(k, v) { this.where.push([k, '<', v]); return this; }
    order(k, o) { this.orders.push(`"${k}" ${o?.ascending === false ? 'desc' : 'asc'}`); return this; }
    range(a, b) { this.tail = ` limit ${b - a + 1} offset ${a}`; return this; }
    limit(n) { this.tail = ` limit ${n}`; return this; }
    maybeSingle() { this.single = true; return this; }
    then(ok, no) { return this.run().then(ok, no); }
    async run() {
      const args = [], a = v => { args.push(lit(v)); return '$' + args.length; };
      const w = () => (this.where.length ? ' where ' + this.where.map(([k, op, v]) => op === 'is null' ? `"${k}" is null` : op === 'in' ? `"${k}"::text = any(${a(v.map(String))})` : `"${k}"::text ${op} ${a(String(v))}::text`).join(' and ') : '');
      const list = this.cols === '*' ? '*' : this.cols.split(',').map(c => `"${c.trim()}"`).join(',');
      const ret = this.returning ? ` returning ${list}` : '';
      let sql;
      const cast = v => `(jsonb_populate_record(null::public."${this.t}",${a(v)}::jsonb))`;
      if (this.op === 'select') sql = `select ${list} from public."${this.t}"` + w() + (this.orders.length ? ' order by ' + this.orders.join(',') : '') + this.tail;
      else if (this.op === 'delete') sql = `delete from public."${this.t}"` + w() + ret;
      else if (this.op === 'update') { const keys = Object.keys(this.v); const json = a(this.v); sql = `update public."${this.t}" set ` + keys.map(k => `"${k}"=(jsonb_populate_record(null::public."${this.t}",${json}::jsonb))."${k}"`).join(',') + w() + ret; }
      else {
        const keys = Object.keys(this.v), rec = cast(this.v);
        sql = `insert into public."${this.t}"(${keys.map(k => `"${k}"`).join(',')}) select ${keys.map(k => `r."${k}"`).join(',')} from (select ${rec}.*) r`;
        if (this.op === 'upsert') sql += ` on conflict (${this.o?.onConflict || 'id'}) do update set ` + keys.map(k => `"${k}"=excluded."${k}"`).join(',');
        sql += ret;
      }
      await db.exec(`select set_config('request.jwt.claim.sub','${user}',false), set_config('buildpath.writer','${this.headers['x-buildpath-writer'] || ''}',false); set role authenticated`);
      try {
        // Values as the API sends them: JSON, not driver objects.
        const json = this.op === 'select' ? `select to_jsonb(x) j from (${sql}) x` : this.returning ? `with x as (${sql}) select to_jsonb(x) j from x` : sql;
        const rows = (await db.query(json, args)).rows.map(r => r.j);
        if (this.op === 'select' || this.returning) return {data: this.single ? rows[0] ?? null : rows, error: null};
        return {data: null, error: null};
      } catch (e) { return {data: null, error: {message: e.message, code: e.code}}; }
      finally { await db.exec(`reset role; select set_config('request.jwt.claim.sub','',false), set_config('buildpath.writer','',false)`); }
    }
  }
  return {from: t => new Q(t), rpc: async (fn, args) => {
    await db.exec(`select set_config('request.jwt.claim.sub','${user}',false); set role authenticated`);
    try { const k = Object.keys(args); return {data: (await db.query(`select to_jsonb(x) j from public."${fn}"(${k.map((n, i) => `${n} => $${i + 1}`).join(',')}) x`, Object.values(args))).rows.map(r => r.j), error: null}; }
    catch (e) { return {data: null, error: {message: e.message}}; }
    finally { await db.exec(`reset role; select set_config('request.jwt.claim.sub','',false)`); }
  }};
}
