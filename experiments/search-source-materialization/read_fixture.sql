-- Disposable database overlay only. PostgREST verifies the synthetic JWT.
create table lab_snapshot(id int primary key, job_id int not null references lab_job, fetched_at timestamptz not null, owner_id uuid not null, source_id int references source);
-- Read-side qualification projection: one entry per stored source position, including omissions.
create table read_projected(source_id int references source(id), ordinal int, item jsonb, primary key(source_id, ordinal));
create function materialize_read(i int) returns void language plpgsql as $$
declare d jsonb; r jsonb; item jsonb; n int:=0; k text; v numeric; valid boolean;
begin
 select raw::jsonb into d from source where id=i and source.valid;
 if jsonb_typeof(d->'queries'->'rows') is distinct from 'array' or jsonb_array_length(d->'queries'->'rows')>5000 then raise exception 'unpublishable'; end if;
 for r in select value from jsonb_array_elements(d->'queries'->'rows') loop
  valid:=jsonb_typeof(r)='object' and jsonb_typeof(r->'keys')='array';
  if valid then valid:=jsonb_array_length(r->'keys')=1 and jsonb_typeof(r->'keys'->0)='string' and octet_length(r->'keys'->>0)<=256; end if;
  foreach k in array array['clicks','impressions','ctr','position'] loop
   if jsonb_typeof(r->k) is distinct from 'number' then valid:=false; continue; end if;
   v:=(r->>k)::numeric;
   if v<0 or (k in ('clicks','impressions') and (v>9007199254740991 or (r->>k)!~'^[0-9]+$')) or (k in ('ctr','position') and (v>1000000000 or v<>round(v,6))) then valid:=false; end if;
  end loop;
  item:=null;
  if valid then
   item:=jsonb_build_object('query',r->'keys'->0,'clicks',r->'clicks','impressions',r->'impressions','ctr',r->'ctr','position',r->'position');
   if octet_length(item::text)>1024 then item:=null; end if;
  end if;
  insert into read_projected values(i,n,item); n:=n+1;
 end loop;
end $$;
create function read_unavailable(why text) returns jsonb language sql immutable as $$
 select jsonb_build_object('version','search_queries_v1','state','unavailable','reason',why,'snapshot_id',null,'projection_id',null,'fetched_at',null,'rows','[]'::jsonb,'examined',0,'omitted',0,'retained',null,'has_more',false,'next_cursor',null)
$$;
create function public.queries_read(site_id int, property_name text, first_day date, last_day date, snapshot_id int, projection_id uuid, cursor_pos int, page_limit int) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public as $$
declare s lab_site%rowtype; snap lab_snapshot%rowtype; pub lab_publication%rowtype; result jsonb; candidate jsonb; r record; pos int; examined int:=0; omitted int:=0; items jsonb:='[]'; subject uuid;
begin
 subject := nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub';
 select * into s from lab_site where id=site_id for share;
 if not found or subject is null or s.owner_id<>subject then raise sqlstate 'PT403' using message='denied'; end if;
 if page_limit is null or page_limit<1 or page_limit>25 or first_day is null or last_day is null or last_day<first_day or property_name is null or (snapshot_id is null)<>(projection_id is null) or (snapshot_id is null)<>(cursor_pos is null) or coalesce(cursor_pos,0)<0 then raise sqlstate 'PT400' using message='invalid request'; end if;
 if property_name not in ('sc-domain:'||s.host,'https://'||s.host||'/') then return read_unavailable(case when snapshot_id is null then 'unsupported_property' else 'snapshot_changed' end); end if;
 if snapshot_id is null then
  select x.* into snap from lab_snapshot x join lab_job j on j.id=x.job_id where j.site_id=s.id and j.host=s.host and j.property=property_name and j.first_day=queries_read.first_day and j.last_day=queries_read.last_day order by x.fetched_at desc,x.id desc limit 1;
  if not found then return read_unavailable('no_snapshot'); end if;
 else
  select x.* into snap from lab_snapshot x join lab_job j on j.id=x.job_id where x.id=snapshot_id and j.site_id=s.id and j.host=s.host and j.property=property_name and j.first_day=queries_read.first_day and j.last_day=queries_read.last_day;
  if not found then return read_unavailable('snapshot_changed'); end if;
 end if;
 if snap.owner_id<>s.owner_id then return read_unavailable(case when snapshot_id is null then 'index_pending' else 'snapshot_changed' end); end if;
 select lp.* into pub from lab_publication lp join source src on src.id=lp.source_id where lp.source_id=snap.source_id and src.valid and (projection_id is null or lp.version=projection_id) for share of src;
 if not found then return read_unavailable(case when snapshot_id is null then 'index_pending' else 'snapshot_changed' end); end if;
 pos:=coalesce(cursor_pos,0);
 if pos>pub.retained then raise sqlstate 'PT400' using message='invalid request'; end if;
 result:=jsonb_build_object('version','search_queries_v1','state','available','reason',null,'snapshot_id',snap.id::text,'projection_id',pub.version,'fetched_at',to_char(snap.fetched_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),'rows',items,'examined',0,'omitted',0,'retained',pub.retained,'has_more',pos<pub.retained,'next_cursor',case when pos<pub.retained then pos else null end);
 for r in select ordinal,item from read_projected where source_id=snap.source_id and ordinal>=pos order by ordinal limit page_limit loop
  if r.ordinal<>pos then raise exception 'projection_incomplete'; end if;
  candidate:=result || jsonb_build_object('rows',case when r.item is null then items else items||jsonb_build_array(r.item) end,'examined',examined+1,'omitted',omitted+case when r.item is null then 1 else 0 end,'has_more',pos+1<pub.retained,'next_cursor',case when pos+1<pub.retained then pos+1 else null end);
  if octet_length(candidate::text)>16384 then
   if examined=0 then raise exception 'envelope_too_large'; end if;
   exit;
  end if;
  result:=candidate; items:=result->'rows'; examined:=examined+1; omitted:=(result->>'omitted')::int; pos:=pos+1;
 end loop;
 if examined<least(page_limit,pub.retained-coalesce(cursor_pos,0)) and (result->>'has_more')::boolean and not exists(select 1 from read_projected where source_id=snap.source_id and ordinal=pos) then raise exception 'projection_incomplete'; end if;
 return result;
end $$;
revoke all on function public.queries_read(int,text,date,date,int,uuid,int,int) from public,anon;
grant execute on function public.queries_read(int,text,date,date,int,uuid,int,int) to authenticated;
