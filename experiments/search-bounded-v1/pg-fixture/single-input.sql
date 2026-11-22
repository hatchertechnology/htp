-- Synthetic disposable fixture only: not a migration or production function.
\set ON_ERROR_STOP on
alter table fixture.jobs alter column lease drop not null;
alter table fixture.jobs add column completed boolean not null default false;
alter table fixture.jobs add column start_date date not null default '2026-10-01';
alter table fixture.jobs add column end_date date not null default '2026-10-27';
grant update on fixture.sites to fixture_owner;
create table fixture.source_single(
 id bigint generated always as identity primary key, job_id integer not null references fixture.jobs(id),
 site_id integer not null, owner_id uuid not null, host text not null, property text not null,
 start_date date not null, end_date date not null, original_lease uuid not null, generation uuid not null,
 receipt uuid unique not null, source_bytes bytea not null check(octet_length(source_bytes)<=65536),
 fetched_at timestamptz not null default clock_timestamp());
create index source_single_latest on fixture.source_single(job_id,fetched_at desc,id desc);
create table fixture.projection_single(source_id bigint primary key references fixture.source_single(id) on delete cascade,
 projection_id uuid unique not null default gen_random_uuid(), projection_rows jsonb not null);
alter table fixture.source_single enable row level security;
alter table fixture.projection_single enable row level security;
create policy source_single_owner on fixture.source_single to fixture_owner using (true) with check (true);
create policy projection_single_owner on fixture.projection_single to fixture_owner using (true) with check (true);
grant select,insert on fixture.source_single,fixture.projection_single to fixture_owner;
grant delete on fixture.projection_single to fixture_owner;
grant usage,select on sequence fixture.source_single_id_seq to fixture_owner;
-- Test-only trigger injection: no failure switch is present in the completion signature.
create function fixture.test_inject() returns trigger language plpgsql set search_path='' as $$
begin if current_setting('fixture.fail_point',true)=tg_argv[0] then raise exception 'synthetic_rollback_%',tg_argv[0]; end if; return new; end $$;
create trigger test_fail_source after insert on fixture.source_single for each row execute function fixture.test_inject('source');
create trigger test_fail_projection after insert on fixture.projection_single for each row execute function fixture.test_inject('projection');
-- Synthetic guard: a source update invalidates the published projection in the same transaction.
create function fixture.invalidate_single() returns trigger language plpgsql security definer set search_path='' as $$
begin delete from fixture.projection_single where source_id=old.id; return new; end $$;
alter function fixture.invalidate_single() owner to fixture_owner;
create trigger invalidate_single after update on fixture.source_single for each row execute function fixture.invalidate_single();
create function fixture.no_projection_update() returns trigger language plpgsql set search_path='' as $$
begin raise exception 'projection_immutable'; end $$;
create trigger no_projection_update before update on fixture.projection_single for each row execute function fixture.no_projection_update();

create function fixture.complete_single(job integer, expected_owner uuid, lease_id uuid, generation_id uuid, receipt_id uuid, raw bytea)
returns bigint language plpgsql security definer set search_path='' as $$
declare j fixture.jobs%rowtype; w fixture.sites%rowtype; initial_site integer; doc jsonb; item jsonb;
 out_rows jsonb := '[]'::jsonb; projected jsonb; prior fixture.source_single%rowtype;
 saved bigint; n numeric; key text;
begin
 if job is null or expected_owner is null or lease_id is null or generation_id is null or receipt_id is null then raise exception 'invalid_request'; end if;
 -- The DB protocol already received/allocated the bytea; this bounds only this function's parsing.
 if raw is null or octet_length(raw)>65536 then raise exception 'input_limit'; end if;
 -- Lock order follows site then job; recheck the job association after both locks.
 select site_id into initial_site from fixture.jobs where id=job;
 if not found then raise exception 'denied'; end if;
 select * into w from fixture.sites where id=initial_site for share;
 if not found or w.owner_id is distinct from expected_owner then raise exception 'denied'; end if;
 select * into j from fixture.jobs where id=job for update;
 if not found or j.site_id is distinct from initial_site or j.host is distinct from w.host then raise exception 'denied'; end if;
 -- Derive output from the sole, bounded source even on replay; JSONB duplicate keys collapse.
 begin doc := convert_from(raw,'UTF8')::jsonb; exception when others then raise exception 'invalid_source'; end;
 if jsonb_typeof(doc) is distinct from 'object' or not (doc ? 'rows') or (select count(*) from jsonb_object_keys(doc))<>1 or jsonb_typeof(doc->'rows') is distinct from 'array' then raise exception 'invalid_source'; end if;
 if jsonb_array_length(doc->'rows')>25 then raise exception 'row_limit'; end if;
 for item in select value from jsonb_array_elements(doc->'rows') loop
   if jsonb_typeof(item) is distinct from 'object' or (select count(*) from jsonb_object_keys(item))<>5 or not (item ?& array['query','clicks','impressions','ctr','position']) or jsonb_typeof(item->'query') is distinct from 'string' or octet_length(item->>'query')>256 then raise exception 'invalid_row'; end if;
   foreach key in array array['clicks','impressions','ctr','position'] loop
     if jsonb_typeof(item->key) is distinct from 'number' then raise exception 'invalid_row'; end if;
     n := (item->>key)::numeric;
     if n<0 or (key in ('clicks','impressions') and (n>9007199254740991 or n<>trunc(n))) or (key in ('ctr','position') and (n>1000000000 or n<>round(n,6))) then raise exception 'invalid_row'; end if;
   end loop;
   projected := jsonb_build_object('query',item->'query','clicks',item->'clicks','impressions',item->'impressions','ctr',item->'ctr','position',item->'position');
   if octet_length(convert_to(projected::text,'UTF8'))>1024 then raise exception 'row_byte_limit'; end if;
   out_rows := out_rows || jsonb_build_array(projected);
 end loop;
 -- Committed receipt is checked before the current lease/generation fence. It is
 -- scoped to owner/site/job/host/property/date/original lease/generation and exact bytes.
 select * into prior from fixture.source_single where receipt=receipt_id;
 if found then
   if prior.job_id<>job or prior.site_id<>w.id or prior.owner_id<>expected_owner or prior.host<>j.host or prior.property<>j.property or prior.start_date<>j.start_date or prior.end_date<>j.end_date or prior.original_lease<>lease_id or prior.generation<>generation_id or prior.source_bytes<>raw then raise exception 'receipt_conflict'; end if;
   if not exists(select 1 from fixture.projection_single p where p.source_id=prior.id and p.projection_rows=out_rows) then raise exception 'receipt_incomplete'; end if;
   return prior.id;
 end if;
 if j.completed or j.lease is distinct from lease_id or j.generation is distinct from generation_id then raise exception 'fenced'; end if;
 -- Unique receipt is a final duplicate barrier even when unrelated jobs race.
 insert into fixture.source_single(job_id,site_id,owner_id,host,property,start_date,end_date,original_lease,generation,receipt,source_bytes)
 values(job,w.id,expected_owner,j.host,j.property,j.start_date,j.end_date,lease_id,generation_id,receipt_id,raw)
 on conflict (receipt) do nothing returning id into saved;
 if saved is null then raise exception 'receipt_conflict'; end if;
 insert into fixture.projection_single(source_id,projection_rows) values(saved,out_rows);
 update fixture.jobs set lease=null,completed=true where id=job;
 return saved;
end $$;
alter function fixture.complete_single(integer,uuid,uuid,uuid,uuid,bytea) owner to fixture_owner;
revoke all on function fixture.complete_single(integer,uuid,uuid,uuid,uuid,bytea) from public;
grant execute on function fixture.complete_single(integer,uuid,uuid,uuid,uuid,bytea) to fixture_completion;

-- Metadata/pin read for the same source/projection; no reference to source_bytes.
create function fixture.read_single(subject uuid, site integer, prop text, from_date date, to_date date, pin bigint, version uuid, p_cursor integer default 0, p_limit integer default 25)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare src record; result fixture.projection_single%rowtype; page_rows jsonb; total integer; next_position integer;
begin
 if p_cursor is null or p_limit is null or p_cursor<0 or p_cursor>25 or p_limit<1 or p_limit>25 then raise exception 'invalid_request'; end if;
 if (pin is null) <> (version is null) then raise exception 'invalid_request'; end if;
 if not exists(select 1 from fixture.sites w where w.id=site and w.owner_id=subject) then raise exception 'denied'; end if;
 select s.id,s.fetched_at into src from fixture.sites w join fixture.jobs j on j.site_id=w.id and j.host=w.host and j.property=prop and j.start_date=from_date and j.end_date=to_date
 join fixture.source_single s on s.job_id=j.id and s.site_id=w.id and s.owner_id=w.owner_id and s.host=w.host and s.property=j.property and s.start_date=j.start_date and s.end_date=j.end_date
 where w.id=site and w.owner_id=subject and (pin is null or s.id=pin)
 order by s.fetched_at desc,s.id desc limit 1;
 if not found then return jsonb_build_object('state',case when pin is null then 'no_snapshot' else 'snapshot_changed' end); end if;
 select * into result from fixture.projection_single p where p.source_id=src.id and (version is null or p.projection_id=version);
 if not found then return jsonb_build_object('state',case when pin is null then 'index_pending' else 'snapshot_changed' end); end if;
 total := jsonb_array_length(result.projection_rows);
 if p_cursor>total then raise exception 'invalid_request'; end if;
 select coalesce(jsonb_agg(e.value order by e.ordinality),'[]'::jsonb) into page_rows from jsonb_array_elements(result.projection_rows) with ordinality as e(value,ordinality) where e.ordinality>p_cursor and e.ordinality<=p_cursor+p_limit;
 next_position := least(total,p_cursor+p_limit);
 return jsonb_build_object('state','available','source_id',src.id,'projection_id',result.projection_id,'fetched_at',src.fetched_at,'rows',page_rows,'has_more',next_position<total,'next_cursor',case when next_position<total then next_position else null end);
end $$;
alter function fixture.read_single(uuid,integer,text,date,date,bigint,uuid,integer,integer) owner to fixture_owner;
revoke all on function fixture.read_single(uuid,integer,text,date,date,bigint,uuid,integer,integer) from public;
grant execute on function fixture.read_single(uuid,integer,text,date,date,bigint,uuid,integer,integer) to fixture_read;

do $$ begin
 if has_function_privilege('fixture_read','fixture.complete_single(integer,uuid,uuid,uuid,uuid,bytea)','execute') or has_function_privilege('fixture_authenticated','fixture.complete_single(integer,uuid,uuid,uuid,uuid,bytea)','execute') or has_function_privilege('fixture_service','fixture.complete_single(integer,uuid,uuid,uuid,uuid,bytea)','execute') or has_function_privilege('fixture_completion','fixture.read_single(uuid,integer,text,date,date,bigint,uuid,integer,integer)','execute') or has_function_privilege('fixture_authenticated','fixture.read_single(uuid,integer,text,date,date,bigint,uuid,integer,integer)','execute') or has_table_privilege('fixture_completion','fixture.source_single','insert') then raise exception 'unexpected_access'; end if;
end $$;
insert into fixture.sites values (2,'00000000-0000-4000-8000-000000000002','other.example.com');
insert into fixture.jobs(id,site_id,host,property,lease,generation) values
 (11,1,'www.example.com','sc-domain:www.example.com','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020'),
 (12,1,'www.example.com','sc-domain:www.example.com','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020'),
 (20,2,'other.example.com','sc-domain:other.example.com','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020');
set role fixture_completion;
do $$ declare raw bytea := convert_to('{"rows":[{"query":"cleaning","clicks":1,"impressions":5,"ctr":0.2,"position":2},{"query":"second","clicks":2,"impressions":8,"ctr":0.25,"position":3}]}','UTF8'); a bigint; b bigint; begin
 perform set_config('fixture.fail_point','source',true);
 begin perform fixture.complete_single(10,'00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000051',raw); raise exception 'missing_rollback'; exception when raise_exception then if sqlerrm <> 'synthetic_rollback_source' then raise; end if; end;
 perform set_config('fixture.fail_point','projection',true);
 begin perform fixture.complete_single(10,'00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000051',raw); raise exception 'missing_rollback'; exception when raise_exception then if sqlerrm <> 'synthetic_rollback_projection' then raise; end if; end;
 perform set_config('fixture.fail_point','',true);
 begin perform fixture.complete_single(10,'00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000099','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000051',raw); raise exception 'missing_fence'; exception when raise_exception then if sqlerrm <> 'fenced' then raise; end if; end;
 begin perform fixture.complete_single(10,'00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000051',decode(repeat('61',65537),'hex')); raise exception 'missing_limit'; exception when raise_exception then if sqlerrm <> 'input_limit' then raise; end if; end;
 begin perform fixture.complete_single(10,'00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000051',decode('ff','hex')); raise exception 'missing_utf8'; exception when raise_exception then if sqlerrm <> 'invalid_source' then raise; end if; end;
 begin perform fixture.complete_single(10,'00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000054',convert_to('{"rows":[' || repeat('{"query":"x","clicks":1,"impressions":1,"ctr":0,"position":0},',25) || '{"query":"x","clicks":1,"impressions":1,"ctr":0,"position":0}]}','UTF8')); raise exception 'missing_row_limit'; exception when raise_exception then if sqlerrm <> 'row_limit' then raise; end if; end;
 a:=fixture.complete_single(10,'00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000051',raw);
 -- Same receipt succeeds after initial completion cleared the current lease.
 b:=fixture.complete_single(10,'00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000051',raw);
 if a<>b then raise exception 'retry_changed_id'; end if;
 begin perform fixture.complete_single(10,'00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000051',convert_to('{"rows":[]}','UTF8')); raise exception 'missing_conflict'; exception when raise_exception then if sqlerrm <> 'receipt_conflict' then raise; end if; end;
 begin perform fixture.complete_single(10,'00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000051',raw); raise exception 'missing_owner_denial'; exception when raise_exception then if sqlerrm <> 'denied' then raise; end if; end;
 -- Exactly 65536 bytes succeeds on a different still-active job.
 perform fixture.complete_single(11,'00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000052',convert_to('{"rows":[]}' || repeat(' ',65536-octet_length('{"rows":[]}')),'UTF8'));
 -- JSONB collapses duplicate keys; this direct fixture path accepts last-wins.
 perform fixture.complete_single(12,'00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000053',convert_to('{"rows":[{"query":"discarded","clicks":1,"impressions":1,"ctr":0,"position":0}],"rows":[]}','UTF8'));
end $$;
reset role;
do $$ begin
 if (select count(*) from fixture.source_single)<>3 or (select count(*) from fixture.projection_single)<>3 then raise exception 'partial_or_duplicate'; end if;
 if exists(select 1 from fixture.source_single s join fixture.projection_single p on p.source_id=s.id where p.projection_rows is distinct from (convert_from(s.source_bytes,'UTF8')::jsonb)->'rows') then raise exception 'source_projection_mismatch'; end if;
 if not exists(select 1 from fixture.jobs where id=10 and completed and lease is null) then raise exception 'lease_not_completed'; end if;
 if not exists(select 1 from fixture.source_single s join fixture.projection_single p on p.source_id=s.id where s.receipt='00000000-0000-4000-8000-000000000053' and p.projection_rows='[]'::jsonb) then raise exception 'duplicate_collapse_not_observed'; end if;
end $$;
-- Replace lease and generation after successful commit; original receipt still reconciles.
update fixture.jobs set completed=false,lease='00000000-0000-4000-8000-000000000099',generation='00000000-0000-4000-8000-000000000098' where id=10;
do $$ declare original_id bigint; retried bigint; raw bytea := convert_to('{"rows":[{"query":"cleaning","clicks":1,"impressions":5,"ctr":0.2,"position":2},{"query":"second","clicks":2,"impressions":8,"ctr":0.25,"position":3}]}','UTF8'); begin
 select id into original_id from fixture.source_single where receipt='00000000-0000-4000-8000-000000000051';
 set local role fixture_completion;
 retried:=fixture.complete_single(10,'00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000051',raw);
 if retried<>original_id then raise exception 'stale_retry_changed_id'; end if;
 begin perform fixture.complete_single(10,'00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000055',raw); raise exception 'stale_new_accepted'; exception when raise_exception then if sqlerrm <> 'fenced' then raise; end if; end;
end $$;
set role fixture_completion;
do $$ declare raw bytea := convert_to('{"rows":[{"query":"cleaning","clicks":1,"impressions":5,"ctr":0.2,"position":2},{"query":"second","clicks":2,"impressions":8,"ctr":0.25,"position":3}]}','UTF8'); begin
 begin perform fixture.complete_single(20,'00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000051',raw); raise exception 'cross_job_receipt_accepted'; exception when raise_exception then if sqlerrm <> 'receipt_conflict' then raise; end if; end;
 begin perform fixture.complete_single(10,'00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000099','00000000-0000-4000-8000-000000000098','00000000-0000-4000-8000-000000000051',raw); raise exception 'new_lease_old_receipt_accepted'; exception when raise_exception then if sqlerrm <> 'receipt_conflict' then raise; end if; end;
end $$;
reset role;
do $$ begin if exists(select 1 from fixture.source_single where job_id=20) then raise exception 'cross_owner_duplicate'; end if; end $$;
do $$ begin
 if (select count(*) from fixture.source_single where job_id=10)<>1 or not exists(select 1 from fixture.jobs where id=10 and not completed and lease='00000000-0000-4000-8000-000000000099' and generation='00000000-0000-4000-8000-000000000098') then raise exception 'retry_mutated_new_lease'; end if;
end $$;
-- An ownership transfer denies replay by the former owner before receipt disclosure.
update fixture.sites set owner_id='00000000-0000-4000-8000-000000000002' where id=1;
set role fixture_completion;
do $$ declare raw bytea := convert_to('{"rows":[{"query":"cleaning","clicks":1,"impressions":5,"ctr":0.2,"position":2},{"query":"second","clicks":2,"impressions":8,"ctr":0.25,"position":3}]}','UTF8'); begin
 begin perform fixture.complete_single(10,'00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000051',raw); raise exception 'former_owner_accepted'; exception when raise_exception then if sqlerrm <> 'denied' then raise; end if; end;
 begin perform fixture.complete_single(10,'00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000051',raw); raise exception 'new_owner_old_receipt_accepted'; exception when raise_exception then if sqlerrm <> 'receipt_conflict' then raise; end if; end;
end $$;
reset role;
update fixture.sites set owner_id='00000000-0000-4000-8000-000000000001' where id=1;
do $$ begin if (select count(*) from fixture.source_single where job_id=10)<>1 then raise exception 'owner_transfer_duplicate'; end if; end $$;
-- Connect single-input publication to metadata/pin read. Newer unindexed source cannot fall back.
insert into fixture.source_single(job_id,site_id,owner_id,host,property,start_date,end_date,original_lease,generation,receipt,source_bytes,fetched_at)
values(10,1,'00000000-0000-4000-8000-000000000001','www.example.com','sc-domain:www.example.com','2026-10-01','2026-10-27','00000000-0000-4000-8000-000000000099','00000000-0000-4000-8000-000000000098','00000000-0000-4000-8000-000000000056',convert_to('{"rows":[]}','UTF8'),clock_timestamp()+interval '1 day');
do $$ declare old_id bigint; version uuid; result jsonb; begin
 select s.id,p.projection_id into old_id,version from fixture.source_single s join fixture.projection_single p on p.source_id=s.id where s.receipt='00000000-0000-4000-8000-000000000051';
 set local role fixture_read;
 result:=fixture.read_single('00000000-0000-4000-8000-000000000001',1,'sc-domain:www.example.com','2026-10-01','2026-10-27',null,null);
 if result->>'state'<>'index_pending' then raise exception 'latest_unindexed_fell_back: %',result; end if;
 result:=fixture.read_single('00000000-0000-4000-8000-000000000001',1,'sc-domain:www.example.com','2026-10-01','2026-10-27',old_id,version);
 if result->>'state'<>'available' or result->'rows'->0->>'query'<>'cleaning' then raise exception 'pinned_read_failed: %',result; end if;
 result:=fixture.read_single('00000000-0000-4000-8000-000000000001',1,'sc-domain:www.example.com','2026-10-01','2026-10-27',old_id,version,0,1);
 if result->>'state'<>'available' or result->'rows'->0->>'query'<>'cleaning' or result->>'next_cursor'<>'1' or result->>'has_more'<>'true' then raise exception 'first_page_failed: %',result; end if;
 result:=fixture.read_single('00000000-0000-4000-8000-000000000001',1,'sc-domain:www.example.com','2026-10-01','2026-10-27',old_id,version,1,1);
 if result->'rows'->0->>'query'<>'second' or result->>'has_more'<>'false' or result->'next_cursor'<>'null'::jsonb then raise exception 'continuation_failed: %',result; end if;
 result:=fixture.read_single('00000000-0000-4000-8000-000000000001',1,'sc-domain:www.example.com','2026-10-01','2026-10-27',old_id,'00000000-0000-4000-8000-000000000099');
 if result->>'state'<>'snapshot_changed' then raise exception 'wrong_pin_exposed'; end if;
 begin perform fixture.read_single('00000000-0000-4000-8000-000000000002',1,'sc-domain:www.example.com','2026-10-01','2026-10-27',old_id,version); raise exception 'missing_owner_denial'; exception when raise_exception then if sqlerrm <> 'denied' then raise; end if; end;
end $$;
-- Immutability trigger rejects update even by fixture admin while enabled.
do $$ declare pid bigint; begin
 select source_id into pid from fixture.projection_single p join fixture.source_single s on s.id=p.source_id where s.receipt='00000000-0000-4000-8000-000000000051';
 begin update fixture.projection_single set projection_rows='[]' where source_id=pid; raise exception 'missing_immutable_guard'; exception when raise_exception then if sqlerrm <> 'projection_immutable' then raise; end if; end;
end $$;
-- Simulate privileged trigger bypass/corruption to prove replay checks derived equality.
alter table fixture.projection_single disable trigger no_projection_update;
update fixture.projection_single set projection_rows='[]' where source_id=(select id from fixture.source_single where receipt='00000000-0000-4000-8000-000000000051');
alter table fixture.projection_single enable trigger no_projection_update;
set role fixture_completion;
do $$ declare raw bytea := convert_to('{"rows":[{"query":"cleaning","clicks":1,"impressions":5,"ctr":0.2,"position":2},{"query":"second","clicks":2,"impressions":8,"ctr":0.25,"position":3}]}','UTF8'); begin
 begin perform fixture.complete_single(10,'00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000051',raw); raise exception 'corrupt_projection_accepted'; exception when raise_exception then if sqlerrm <> 'receipt_incomplete' then raise; end if; end;
end $$;
reset role;
-- Restore only this disposable test record, then source update invalidates it atomically.
alter table fixture.projection_single disable trigger no_projection_update;
update fixture.projection_single p set projection_rows=(convert_from(s.source_bytes,'UTF8')::jsonb)->'rows' from fixture.source_single s where p.source_id=s.id and s.receipt='00000000-0000-4000-8000-000000000051';
alter table fixture.projection_single enable trigger no_projection_update;
do $$ declare old_id bigint; version uuid; result jsonb; begin
 select s.id,p.projection_id into old_id,version from fixture.source_single s join fixture.projection_single p on p.source_id=s.id where s.receipt='00000000-0000-4000-8000-000000000051';
 update fixture.source_single set source_bytes=convert_to('{"rows":[]}','UTF8') where id=old_id;
 if exists(select 1 from fixture.projection_single where source_id=old_id) then raise exception 'source_update_did_not_invalidate'; end if;
 set local role fixture_read;
 result:=fixture.read_single('00000000-0000-4000-8000-000000000001',1,'sc-domain:www.example.com','2026-10-01','2026-10-27',old_id,version);
 if result->>'state'<>'snapshot_changed' then raise exception 'invalidated_pin_available'; end if;
end $$;
-- Missing projection on a receipt is explicit, not re-created during replay.
delete from fixture.projection_single where source_id=(select id from fixture.source_single where receipt='00000000-0000-4000-8000-000000000052');
set role fixture_completion;
do $$ begin
 begin perform fixture.complete_single(11,'00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000052',convert_to('{"rows":[]}' || repeat(' ',65536-octet_length('{"rows":[]}')),'UTF8')); raise exception 'missing_projection_recreated'; exception when raise_exception then if sqlerrm <> 'receipt_incomplete' then raise; end if; end;
end $$;
reset role;
do $$ begin
 if (select count(*) from fixture.source_single where job_id=11)<>1 then raise exception 'duplicate_after_missing_projection'; end if;
end $$;
-- Synthetic job for the two-connection retry test in overlap_test.py.
insert into fixture.jobs(id,site_id,host,property,lease,generation) values(13,1,'www.example.com','sc-domain:www.example.com','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020');
select 'PASS receipt-first stale replay, scoped identity, atomic completion, pin/latest, mismatch and update invalidation';
