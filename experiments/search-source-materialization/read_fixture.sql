-- Disposable database overlay only. PostgREST verifies the synthetic JWT.
create table lab_snapshot(id int primary key, job_id int not null references lab_job, fetched_at timestamptz not null, owner_id uuid not null, source_id int references source);
create function public.queries_read(site_id int, property_name text, first_day date, last_day date, snapshot_id int, projection_id uuid, cursor_pos int, page_limit int) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare s lab_site%rowtype; snap lab_snapshot%rowtype; pub lab_publication%rowtype; p jsonb; result jsonb; n int; subject uuid;
begin
 subject := nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub';
 select * into s from lab_site where id=site_id for share;
 if not found or subject is null or s.owner_id<>subject then raise sqlstate 'PT403' using message='denied'; end if;
 if page_limit is null or page_limit<1 or page_limit>25 or first_day is null or last_day is null or last_day<first_day or property_name is null or (snapshot_id is null)<>(projection_id is null) or (snapshot_id is null)<>(cursor_pos is null) or coalesce(cursor_pos,0)<0 then raise sqlstate 'PT400' using message='invalid request'; end if;
 if property_name not in ('sc-domain:'||s.host,'https://'||s.host||'/') then return jsonb_build_object('state','unavailable','reason',case when snapshot_id is null then 'unsupported_property' else 'snapshot_changed' end); end if;
 if snapshot_id is null then
  select x.* into snap from lab_snapshot x join lab_job j on j.id=x.job_id where j.site_id=s.id and j.host=s.host and j.property=property_name and j.first_day=queries_read.first_day and j.last_day=queries_read.last_day order by x.fetched_at desc,x.id desc limit 1;
  if not found then return '{"state":"unavailable","reason":"no_snapshot"}'::jsonb; end if;
 else
  select x.* into snap from lab_snapshot x join lab_job j on j.id=x.job_id where x.id=snapshot_id and j.site_id=s.id and j.host=s.host and j.property=property_name and j.first_day=queries_read.first_day and j.last_day=queries_read.last_day;
  if not found then return '{"state":"unavailable","reason":"snapshot_changed"}'::jsonb; end if;
 end if;
 if snap.owner_id<>s.owner_id then return jsonb_build_object('state','unavailable','reason',case when snapshot_id is null then 'index_pending' else 'snapshot_changed' end); end if;
 select lp.* into pub from lab_publication lp join source src on src.id=lp.source_id where lp.source_id=snap.source_id and src.valid and (projection_id is null or lp.version=projection_id) for share of src;
 if not found then return jsonb_build_object('state','unavailable','reason',case when snapshot_id is null then 'index_pending' else 'snapshot_changed' end); end if;
 n:=page_limit;
 loop
  p:=page(snap.source_id,coalesce(cursor_pos,0),n)::jsonb;
  result:=p || jsonb_build_object('snapshot_id',snap.id::text,'projection_id',pub.version,'retained',pub.retained,'fetched_at',snap.fetched_at);
  if octet_length(result::text)<=16384 then return result; end if;
  if n=1 then return '{"state":"unavailable","reason":"page_too_large"}'::jsonb; end if;
  n:=n-1;
 end loop;
end $$;
revoke all on function public.queries_read(int,text,date,date,int,uuid,int,int) from public,anon;
grant execute on function public.queries_read(int,text,date,date,int,uuid,int,int) to authenticated;
