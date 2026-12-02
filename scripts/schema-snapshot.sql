-- Ported from LifePath scripts/schema-snapshot.sql @ f664ba8 (schemas: public and private; BuildPath has no pg_cron jobs yet).
-- Schema snapshot: one line per table, column, constraint, index, view, function (body hash), policy, trigger,
-- privilege, bucket, cron job, extension and type in the app's schemas. Read-only. Run it on a live database (Supabase
-- SQL editor, or the Supabase MCP execute_sql) and compare with `node scripts/schema-snapshot.mjs`, which builds the
-- repo's migrations in a throwaway database. See docs/database-workflow.md.
with s as (select unnest(array['public','private']) n),
obj as (
 -- tables / views / sequences
 select 'relation' k, n.nspname||'.'||c.relname id,
  c.relkind::text||' rls='||c.relrowsecurity||' force='||c.relforcerowsecurity d
 from pg_class c join pg_namespace n on n.oid=c.relnamespace
 where n.nspname in (select n from s) and c.relkind in ('r','v','m','S','p')
 union all
 select 'column', n.nspname||'.'||c.relname||'.'||a.attname,
  format_type(a.atttypid,a.atttypmod)||case when a.attnotnull then ' not null' else '' end
  ||coalesce(' default '||pg_get_expr(ad.adbin,ad.adrelid),'')||case when a.attidentity<>'' then ' identity '||a.attidentity::text else '' end
  ||case when a.attgenerated<>'' then ' generated' else '' end
 from pg_attribute a join pg_class c on c.oid=a.attrelid join pg_namespace n on n.oid=c.relnamespace
 left join pg_attrdef ad on ad.adrelid=a.attrelid and ad.adnum=a.attnum
 where n.nspname in (select n from s) and c.relkind in ('r','v','m','p') and a.attnum>0 and not a.attisdropped
 union all
 select 'constraint', n.nspname||'.'||c.relname||'.'||co.conname, pg_get_constraintdef(co.oid)
 from pg_constraint co join pg_class c on c.oid=co.conrelid join pg_namespace n on n.oid=c.relnamespace
 -- NOT NULL is already on the column lines (Postgres 18 also lists it as a constraint; Supabase runs 17).
 where n.nspname in (select n from s) and co.contype<>'n'
 union all
 select 'index', n.nspname||'.'||i.relname, pg_get_indexdef(i.oid)
 from pg_index x join pg_class i on i.oid=x.indexrelid join pg_namespace n on n.oid=i.relnamespace
 where n.nspname in (select n from s)
 union all
 select 'view', n.nspname||'.'||c.relname, md5(regexp_replace(pg_get_viewdef(c.oid,true),'\s+',' ','g'))
 from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in (select n from s) and c.relkind in ('v','m')
 union all
 select 'function', n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||')',
  -- Comments are left out: the SQL editor and some tools strip them, and they change nothing.
  md5(regexp_replace(regexp_replace(pg_get_functiondef(p.oid),'--[^\n]*','','g'),'\s+',' ','g'))
 from pg_proc p join pg_namespace n on n.oid=p.pronamespace
 where n.nspname in (select n from s) and p.prokind in ('f','p')
  and not exists(select 1 from pg_depend dp where dp.objid=p.oid and dp.deptype='e')
 union all
 select 'policy', schemaname||'.'||tablename||'.'||policyname,
  permissive||' '||cmd||' '||array_to_string(array(select unnest(roles) order by 1),',')
  ||' using:'||coalesce(md5(regexp_replace(qual,'\s+',' ','g')),'-')||' check:'||coalesce(md5(regexp_replace(with_check,'\s+',' ','g')),'-')
 from pg_policies where schemaname in ('public','private','storage')
 union all
 select 'trigger', n.nspname||'.'||c.relname||'.'||t.tgname, pg_get_triggerdef(t.oid)
 from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace
 where not t.tgisinternal and (n.nspname in (select n from s) or (n.nspname='auth' and c.relname='users') or n.nspname='storage' and t.tgname not like 'update_objects%' and t.tgname not like 'enforce_bucket%' and t.tgname not like 'objects_%' and t.tgname not like 'prefixes_%' and t.tgname not like 'protect_%' and t.tgname not like 'buckets_%')
 union all
 -- table privileges for the API roles
 select 'grant', g.table_schema||'.'||g.table_name||' '||g.grantee,
  string_agg(g.privilege_type,',' order by g.privilege_type)
 from information_schema.role_table_grants g
 where g.table_schema in (select n from s) and g.grantee in ('anon','authenticated','service_role','PUBLIC')
 group by g.table_schema,g.table_name,g.grantee
 union all
 select 'column_grant', g.table_schema||'.'||g.table_name||'.'||g.column_name||' '||g.grantee,
  string_agg(g.privilege_type,',' order by g.privilege_type)
 from information_schema.column_privileges g
 join pg_class c on c.relname=g.table_name join pg_namespace n on n.oid=c.relnamespace and n.nspname=g.table_schema
 where g.table_schema in (select n from s) and g.grantee in ('anon','authenticated')
  and not has_table_privilege(g.grantee, (quote_ident(g.table_schema)||'.'||quote_ident(g.table_name))::regclass, g.privilege_type)
 group by g.table_schema,g.table_name,g.column_name,g.grantee
 union all
 select 'execute', n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||') '||r.rolname,
  has_function_privilege(r.oid,p.oid,'execute')::text
 from pg_proc p join pg_namespace n on n.oid=p.pronamespace cross join pg_roles r
 where n.nspname in (select n from s) and r.rolname in ('anon','authenticated','service_role') and p.prokind in ('f','p')
  and not exists(select 1 from pg_depend dp where dp.objid=p.oid and dp.deptype='e')
 union all
 select 'function_attrs', n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||')',
  'secdef='||p.prosecdef||' vol='||p.provolatile::text||' cfg='||coalesce(array_to_string(p.proconfig,';'),'-')||' owner='||pg_get_userbyid(p.proowner)
 from pg_proc p join pg_namespace n on n.oid=p.pronamespace
 where n.nspname in (select n from s) and p.prokind in ('f','p')
  and not exists(select 1 from pg_depend dp where dp.objid=p.oid and dp.deptype='e')
 union all
 select 'schema_usage', n.nspname||' '||r.rolname, has_schema_privilege(r.oid,n.oid,'usage')::text
 from pg_namespace n cross join pg_roles r where n.nspname in (select n from s) and r.rolname in ('anon','authenticated','service_role')
 union all
 select 'bucket', id, 'public='||public||' limit='||coalesce(file_size_limit::text,'-')||' mime='||coalesce(array_to_string(allowed_mime_types,','),'-') from storage.buckets
 union all
 select 'extension', extname, extversion from pg_extension
 union all
 select 'type', n.nspname||'.'||t.typname, coalesce((select string_agg(enumlabel,',' order by enumsortorder) from pg_enum e where e.enumtypid=t.oid),t.typtype::text)
 from pg_type t join pg_namespace n on n.oid=t.typnamespace
 where n.nspname in (select n from s) and t.typtype in ('e','d','c') and not exists(select 1 from pg_class c where c.reltype=t.oid and c.relkind<>'c')
)
select count(*) n, string_agg(k||chr(9)||id||chr(9)||regexp_replace(coalesce(d,''),'\s+',' ','g'),chr(10) order by k,id) snapshot from obj;
