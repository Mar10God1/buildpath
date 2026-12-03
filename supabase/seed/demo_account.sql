-- The live demo's made-up builder and three made-up jobs (lib/core/demo.ts). Invented people and companies only.
-- Run after 20261202131000_core_read_only_demo.sql. Running it again replaces this demo company and nothing else.
begin;
insert into auth.users(id,instance_id,aud,role,email,encrypted_password,email_confirmed_at,raw_app_meta_data,raw_user_meta_data,created_at,updated_at,confirmation_token,recovery_token,email_change_token_new,email_change)
values('de300000-0000-4000-8000-000000000001','00000000-0000-0000-0000-000000000000','authenticated','authenticated','demo@buildpath-demo.invalid','',now(),'{"provider":"email","providers":["email"]}','{}',now(),now(),'','','','') on conflict (id) do nothing;
insert into auth.identities(user_id,provider,provider_id,identity_data,created_at,updated_at)
select 'de300000-0000-4000-8000-000000000001','email','de300000-0000-4000-8000-000000000001','{"sub":"de300000-0000-4000-8000-000000000001","email":"demo@buildpath-demo.invalid","email_verified":true}',now(),now()
where not exists(select 1 from auth.identities where user_id='de300000-0000-4000-8000-000000000001');
delete from public.organizations where id='de300000-0000-4000-8000-0000000000a0';
insert into public.organizations(id,name,created_by) values('de300000-0000-4000-8000-0000000000a0','Juniper Hill Builders (Demo)','de300000-0000-4000-8000-000000000001');
insert into public.organization_members(organization_id,user_id,role) values('de300000-0000-4000-8000-0000000000a0','de300000-0000-4000-8000-000000000001','owner') on conflict do nothing;
insert into public.companies(id,organization_id,name,company_type) select ('de300000-0000-4000-8000-0000000001'||n)::uuid,'de300000-0000-4000-8000-0000000000a0',name,kind from (values
 ('01','Tallow Creek Electric (Demo)','Electrical'),('02','Pebble & Pipe Plumbing (Demo)','Plumbing'),('03','Wren Cabinet Shop (Demo)','Cabinets'),('04','Fox Hollow Framing (Demo)','Framing')) v(n,name,kind);
insert into public.people(organization_id,company_id,first_name,last_name,title,email) select 'de300000-0000-4000-8000-0000000000a0',('de300000-0000-4000-8000-0000000001'||c)::uuid,f,l,t,lower(f)||'@buildpath-demo.invalid' from (values
 ('01','Odell','Quimby','Electrician'),('02','Marnie','Thistle','Plumber'),('03','Beckett','Larkspur','Cabinet maker'),('04','Tove','Ashdown','Framing lead')) v(c,f,l,t);
insert into public.vendor_profiles(organization_id,company_id,legal_name,contact_name,compliance_status,payment_enrollment_status) select 'de300000-0000-4000-8000-0000000000a0',('de300000-0000-4000-8000-0000000001'||c)::uuid,n,p,s,'not_started' from (values
 ('01','Tallow Creek Electric (Demo)','Odell Quimby','approved'),('02','Pebble & Pipe Plumbing (Demo)','Marnie Thistle','needs_attention'),('03','Wren Cabinet Shop (Demo)','Beckett Larkspur','submitted')) v(c,n,p,s);
insert into public.projects(id,organization_id,name,address,city,state,project_type,baseline_start,target_finish,original_budget,status,project_stage,user_role,construction_mode,created_by,created_at) select ('de300000-0000-4000-8000-0000000002'||n)::uuid,'de300000-0000-4000-8000-0000000000a0',name,addr,'Maplewick','TX',kind,current_date+a,current_date+b,budget,'active','construction','General contractor',mode,'de300000-0000-4000-8000-000000000001',now()-(n||' hours')::interval from (values
 ('01','Larkspur Kitchen Remodel','12 Demo Lane','Residential',-45,20,86000,'Renovation'),
 ('02','Ashdown Custom Home','400 Sample Road','Residential',-150,120,615000,'New construction'),
 ('03','Corner Crumb Bakery','8 Example Street','Commercial',-70,14,142000,'Tenant improvement')) v(n,name,addr,kind,a,b,budget,mode);
insert into public.project_events(project_id,event_type,title,description,start_at,status,cost_impact,schedule_impact_days,created_by) select ('de300000-0000-4000-8000-0000000002'||p)::uuid,k,t,d,now()+(o||' days')::interval,s,c,x,'de300000-0000-4000-8000-000000000001' from (values
 ('01','milestone','Demolition finished','Old cabinets and tile removed.',-38,'complete',null::numeric,null::int),
 ('01','issue','Water damage behind the sink','Soft subfloor found under the old sink cabinet. Photos taken.',-34,'resolved',2400,3),
 ('01','decision','Owner chose quartz counters','Picked the light gray sample at the site visit.',-20,'complete',null,null),
 ('01','inspection','Rough-in inspection passed','Electrical and plumbing both passed.',-15,'complete',null,null),
 ('01','delivery','Cabinets due','Wren Cabinet Shop delivers the base cabinets.',4,'planned',null,null),
 ('02','milestone','Foundation poured','Slab poured and curing.',-120,'complete',null,null),
 ('02','delay','Rain stopped framing','Four days of rain.',-84,'resolved',null,4),
 ('02','change','Owner added a covered porch','Price sent as a change order.',-60,'complete',18500,6),
 ('02','inspection','Framing inspection passed','One hanger corrected the same day.',-30,'complete',null,null),
 ('02','milestone','Windows going in','North side first.',3,'planned',null,null),
 ('03','milestone','Lease space handed over','Keys received.',-70,'complete',null,null),
 ('03','issue','Electrical panel too small','The ovens need a bigger panel.',-48,'resolved',7900,5),
 ('03','inspection','Health department walk-through','Hand sink location approved.',-12,'complete',null,null),
 ('03','milestone','Punch list walk','Walk the space with the owner.',6,'planned',null,null)) v(p,k,t,d,o,s,c,x);
insert into public.evidence(project_id,evidence_type,title,source_system,occurred_at,raw_text,created_by) select ('de300000-0000-4000-8000-0000000002'||p)::uuid,k,t,'demo',now()+(o||' days')::interval,d,'de300000-0000-4000-8000-000000000001' from (values
 ('01','document','Signed kitchen agreement',-50,'Demo agreement. Contract amount $86,000. Work starts after permit.'),
 ('01','note','Site visit notes',-34,'Subfloor soft at sink wall, about 4 by 6 feet. Owner told on site.'),
 ('02','document','Foundation inspection report',-118,'Demo report. Foundation passed with no corrections.'),
 ('02','note','Call with owner about porch',-61,'Owner wants a covered porch off the kitchen, 12 by 16 feet.'),
 ('03','document','Electrical panel quote',-47,'Demo quote from Tallow Creek Electric: 400 amp panel, $7,900.')) v(p,k,t,o,d);
insert into public.change_orders(project_id,number,title,description,reason,line_items,amount,schedule_impact_days,status,requested_by,sent_at,decided_at,decided_by_name,created_by) select ('de300000-0000-4000-8000-0000000002'||p)::uuid,n,t,d,r,jsonb_build_array(jsonb_build_object('description',t,'amount',a)),a,x,s,'Owner',case when s<>'draft' then now()+(o||' days')::interval end,case when s='approved' then now()+((o+2)||' days')::interval end,case when s='approved' then 'Demo Owner' end,'de300000-0000-4000-8000-000000000001' from (values
 ('01',1,'Replace subfloor at sink wall','Remove and replace about 24 square feet.','Hidden water damage',2400::numeric,3,'approved',-33),
 ('01',2,'Under-cabinet lights','Add lights on the long wall.','Owner request',1150,0,'sent',-3),
 ('02',1,'Covered porch','12 by 16 feet with a shingle roof.','Owner request',18500,6,'approved',-60),
 ('02',2,'Upgrade to tankless water heater','Includes the gas line.','Owner request',3300,1,'draft',-1),
 ('03',1,'Larger electrical panel','400 amp panel for the ovens.','Equipment load',7900,5,'approved',-47)) v(p,n,t,d,r,a,x,s,o);
insert into public.daily_logs(project_id,log_date,summary,work_completed,deliveries,issues,safety,weather,open_items,status,created_by) select ('de300000-0000-4000-8000-0000000002'||p)::uuid,current_date+o,s,w,dl,i,'No incidents.',we,op,'final','de300000-0000-4000-8000-000000000001' from (values
 ('01',-2,'Drywall patched and primed.','Patched the sink wall and primed.','Paint and primer.','None.','Clear, 68F','Confirm cabinet delivery window.'),
 ('01',-1,'Painting started.','First coat on the long wall.','None.','One outlet box sits too deep.','Clear, 70F','Electrician to add an extender.'),
 ('02',-1,'House wrap on the north side.','Wrapped the north and east walls.','Windows for the north side.','One window has a cracked corner.','Windy, 61F','Reorder the cracked window.'),
 ('03',-1,'Tile grouted behind the counter.','Grouted and cleaned.','Counter stools.','None.','Clear, 69F','Touch up paint by the door.')) v(p,o,s,w,dl,i,we,op);
insert into public.project_activities(project_id,name,trade,sort_order,planned_start,planned_finish,actual_start,actual_finish,percent_complete) select ('de300000-0000-4000-8000-0000000002'||p)::uuid,n,t,o,current_date+a,current_date+b,case when pc>0 then current_date+a end,case when pc=100 then current_date+b end,pc from (values
 ('01','Demolition','General',10,-45,-38,100),('01','Rough-in','Electrical',20,-32,-16,100),('01','Drywall and paint','Drywall',30,-12,3,70),('01','Cabinets and counters','Cabinets',40,4,14,0),
 ('02','Foundation','Concrete',10,-140,-120,100),('02','Framing','Framing',20,-110,-32,100),('02','Windows and wrap','Framing',30,-6,12,40),('02','Interior finishes','Finishes',40,30,110,0),
 ('03','Electrical','Electrical',10,-60,-30,100),('03','Tile and paint','Finishes',20,-25,4,85),('03','Punch list','General',30,6,14,0)) v(p,n,t,o,a,b,pc);
-- Last: from here on, every sign-in to this account is read-only.
update auth.users set raw_app_meta_data=raw_app_meta_data||'{"bp_read_only":true}' where id='de300000-0000-4000-8000-000000000001';
commit;
