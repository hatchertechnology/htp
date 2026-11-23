-- Disposable synthetic experiment only. No production schema or privileges.
create table source(id int primary key, raw text not null, valid boolean not null default true);
create table projected(source_id int references source(id) on delete cascade, ordinal int, item jsonb not null, primary key(source_id,ordinal));
create function ingest(i int, raw_input text) returns void language plpgsql as $$
declare d jsonb; n int;
begin
 if octet_length(raw_input)>20000000 then raise exception 'source_limit'; end if;
 d:=raw_input::jsonb;
 if jsonb_typeof(d->'queries'->'rows') is distinct from 'array' then raise exception 'incomplete'; end if;
 n:=jsonb_array_length(d->'queries'->'rows');
 if n>5000 then raise exception 'row_limit'; end if;
 if exists(select 1 from jsonb_array_elements(d->'queries'->'rows') r where jsonb_typeof(r->'keys') is distinct from 'array' or jsonb_array_length(r->'keys')<>1 or jsonb_typeof(r->'keys'->0) is distinct from 'string' or octet_length(r->'keys'->>0)>1024 or jsonb_typeof(r->'clicks') is distinct from 'number' or jsonb_typeof(r->'impressions') is distinct from 'number' or jsonb_typeof(r->'ctr') is distinct from 'number' or jsonb_typeof(r->'position') is distinct from 'number') then raise exception 'invalid_row'; end if;
 insert into source values(i,raw_input,true);
 insert into projected select i, ord::int, jsonb_build_object('query',r->'keys'->0,'clicks',r->'clicks','impressions',r->'impressions','ctr',r->'ctr','position',r->'position') from jsonb_array_elements(d->'queries'->'rows') with ordinality x(r,ord);
end $$;
-- Same principle as the receipt fixture: any source UPDATE invalidates its projection.
create function invalidate_source() returns trigger language plpgsql as $$
begin
 new.valid:=false;
 delete from projected where source_id=old.id;
 return new;
end $$;
create trigger source_changed before update on source for each row execute function invalidate_source();
create function page(i int, cursor_pos int, lim int) returns text language plpgsql as $$
declare r record; rows jsonb:='[]'; candidate text; next_pos int:=cursor_pos; seen int:=0; more boolean:=false;
begin
 if i is null or cursor_pos is null or lim is null or cursor_pos<0 or lim<1 or lim>25 then raise exception 'bad_page'; end if;
 if not exists(select 1 from source where id=i and valid) then return '{"state":"snapshot_changed"}'; end if;
 -- One indexed range, bounded to limit + 1; the extra row establishes has_more.
 for r in select ordinal,item from projected where source_id=i and ordinal>cursor_pos order by ordinal limit lim+1 loop
  seen:=seen+1;
  if seen>lim then more:=true; exit; end if;
  -- false is one byte longer than true; reserve enough for either final value.
  candidate:=jsonb_build_object('state','available','rows',rows||jsonb_build_array(r.item),'next_cursor',r.ordinal,'has_more',false)::text;
  if octet_length(candidate)>16384 then more:=true; exit; end if;
  rows:=rows||jsonb_build_array(r.item); next_pos:=r.ordinal;
 end loop;
 if more and next_pos=cursor_pos then raise exception 'item_too_large'; end if;
 return jsonb_build_object('state','available','rows',rows,'next_cursor',next_pos,'has_more',more)::text;
end $$;

-- Integrated protocol, synthetic only. The caller's owner is a trusted fixture assertion.
create table lab_site(id int primary key, owner_id uuid not null, host text not null);
create table lab_job(id int primary key, site_id int not null references lab_site, host text not null, property text not null, first_day date not null, last_day date not null, lease uuid, generation uuid not null, completed boolean not null default false);
create table lab_receipt(receipt uuid primary key, source_id int unique not null references source on delete restrict, job_id int not null, site_id int not null, owner_id uuid not null, host text not null, property text not null, first_day date not null, last_day date not null, lease uuid not null, generation uuid not null, source_hash bytea not null);
create table lab_publication(source_id int primary key references source on delete cascade, version uuid unique not null, retained int not null);
create function test_failure() returns trigger language plpgsql as $$ begin if current_setting('lab.fail',true)=tg_argv[0] then raise exception 'injected_%',tg_argv[0]; end if; return new; end $$;
create trigger fail_source after insert on source for each row execute function test_failure('source');
create trigger fail_receipt after insert on lab_receipt for each row execute function test_failure('receipt');
create trigger fail_publication after insert on lab_publication for each row execute function test_failure('publication');
create function complete_job(job int, owner_id uuid, lease_id uuid, generation_id uuid, receipt_id uuid, source_id int, raw_input text) returns int language plpgsql as $$
declare j lab_job%rowtype; s lab_site%rowtype; r lab_receipt%rowtype; site int; hash bytea; n int;
begin
 if job is null or owner_id is null or lease_id is null or generation_id is null or receipt_id is null or source_id is null or raw_input is null then raise exception 'invalid_request'; end if;
 if octet_length(raw_input)>20000000 then raise exception 'source_limit'; end if;
 select site_id into site from lab_job where id=job;
 select * into s from lab_site where id=site for share;
 if not found or s.owner_id<>owner_id then raise exception 'denied'; end if;
 select * into j from lab_job where id=job for update;
 if not found or j.site_id<>s.id or j.host<>s.host then raise exception 'denied'; end if;
 hash:=sha256(convert_to(raw_input,'UTF8'));
 select * into r from lab_receipt where receipt=receipt_id;
 if found then
  perform 1 from source where id=r.source_id and raw=raw_input and valid for share;
  if not found then raise exception 'receipt_conflict'; end if;
  if (r.job_id,r.site_id,r.owner_id,r.host,r.property,r.first_day,r.last_day,r.lease,r.generation,r.source_id,r.source_hash) is distinct from (j.id,s.id,owner_id,j.host,j.property,j.first_day,j.last_day,lease_id,generation_id,source_id,hash) or not exists(select 1 from source where id=r.source_id and raw=raw_input and valid) then raise exception 'receipt_conflict'; end if;
  select retained into n from lab_publication where lab_publication.source_id=r.source_id;
  if not found or n<>jsonb_array_length(raw_input::jsonb->'queries'->'rows') or exists(
   select 1 from (select ord::int ordinal,jsonb_build_object('query',v->'keys'->0,'clicks',v->'clicks','impressions',v->'impressions','ctr',v->'ctr','position',v->'position') item from jsonb_array_elements(raw_input::jsonb->'queries'->'rows') with ordinality x(v,ord)) e full join (select ordinal,item from projected where projected.source_id=r.source_id) p using(ordinal) where e.ordinal is null or p.ordinal is null or e.item<>p.item
  ) then raise exception 'receipt_incomplete'; end if;
  return r.source_id;
 end if;
 if j.completed or j.lease is distinct from lease_id or j.generation is distinct from generation_id then raise exception 'fenced'; end if;
 perform ingest(source_id,raw_input);
 insert into lab_receipt values(receipt_id,source_id,j.id,s.id,owner_id,j.host,j.property,j.first_day,j.last_day,lease_id,generation_id,hash);
 insert into lab_publication values(source_id,gen_random_uuid(),jsonb_array_length(raw_input::jsonb->'queries'->'rows'));
 update lab_job set lease=null,completed=true where id=job;
 return source_id;
end $$;
-- Lock the source through transaction end; UPDATE/DELETE and this read serialize.
create function published_page(i int, v uuid, cursor_pos int, lim int) returns text language plpgsql as $$
begin
 perform 1 from source s join lab_publication p on p.source_id=s.id where s.id=i and s.valid and p.version=v for share of s;
 if not found then return '{"state":"snapshot_changed"}'; end if;
 return page(i,cursor_pos,lim);
end $$;
