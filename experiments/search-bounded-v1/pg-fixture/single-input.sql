-- Disposable fixture, not a migration. A bounded bytea input is parsed once.
\set ON_ERROR_STOP on
create table fixture.source_single(id bigint generated always as identity primary key, job_id integer not null references fixture.jobs(id), receipt uuid unique not null, source_bytes bytea not null check(octet_length(source_bytes)<=65536));
create table fixture.projection_single(source_id bigint primary key references fixture.source_single(id) on delete cascade, projection_rows jsonb not null);
alter table fixture.source_single enable row level security;
alter table fixture.projection_single enable row level security;
create policy source_single_owner on fixture.source_single to fixture_owner using (true) with check (true);
create policy projection_single_owner on fixture.projection_single to fixture_owner using (true) with check (true);
grant select,insert on fixture.source_single,fixture.projection_single to fixture_owner;
grant usage,select on sequence fixture.source_single_id_seq to fixture_owner;
create function fixture.complete_single(job integer, lease_id uuid, generation_id uuid, receipt_id uuid, raw bytea, fail_stage integer default 0)
returns bigint language plpgsql security definer set search_path='' as $$
declare j fixture.jobs%rowtype; doc jsonb; item jsonb; out_rows jsonb := '[]'::jsonb; projected jsonb; prior fixture.source_single%rowtype; saved bigint; n numeric; key text;
begin
 -- This bounds decoding/JSON parsing inside this function, not network/driver allocation.
 if raw is null or octet_length(raw)>65536 then raise exception 'input_limit'; end if;
 select * into j from fixture.jobs where id=job for update;
 if not found or j.lease is distinct from lease_id or j.generation is distinct from generation_id or not exists(select 1 from fixture.sites w where w.id=j.site_id and w.host=j.host) then raise exception 'fenced'; end if;
 select * into prior from fixture.source_single where receipt=receipt_id;
 if found then
   if prior.job_id=job and prior.source_bytes=raw and exists(select 1 from fixture.projection_single p where p.source_id=prior.id) then return prior.id; end if;
   raise exception 'receipt_conflict';
 end if;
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
 insert into fixture.source_single(job_id,receipt,source_bytes) values(job,receipt_id,raw) returning id into saved;
 if fail_stage=1 then raise exception 'synthetic_rollback'; end if;
 insert into fixture.projection_single(source_id,projection_rows) values(saved,out_rows);
 if fail_stage=2 then raise exception 'synthetic_rollback_after_projection'; end if;
 return saved;
end $$;
alter function fixture.complete_single(integer,uuid,uuid,uuid,bytea,integer) owner to fixture_owner;
revoke all on function fixture.complete_single(integer,uuid,uuid,uuid,bytea,integer) from public;
grant execute on function fixture.complete_single(integer,uuid,uuid,uuid,bytea,integer) to fixture_completion;
do $$ begin
 if has_function_privilege('fixture_read','fixture.complete_single(integer,uuid,uuid,uuid,bytea,integer)','execute') or has_function_privilege('fixture_authenticated','fixture.complete_single(integer,uuid,uuid,uuid,bytea,integer)','execute') or has_table_privilege('fixture_completion','fixture.source_single','insert') then raise exception 'unexpected access'; end if;
end $$;
set role fixture_completion;
do $$ declare raw bytea := convert_to('{"rows":[{"query":"cleaning","clicks":1,"impressions":5,"ctr":0.2,"position":2}]}','UTF8'); a bigint; b bigint; begin
 begin perform fixture.complete_single(10,'00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000051',raw,1); raise exception 'missing_rollback'; exception when raise_exception then if sqlerrm <> 'synthetic_rollback' then raise; end if; end;
 begin perform fixture.complete_single(10,'00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000051',raw,2); raise exception 'missing_second_rollback'; exception when raise_exception then if sqlerrm <> 'synthetic_rollback_after_projection' then raise; end if; end;
 begin perform fixture.complete_single(10,'00000000-0000-4000-8000-000000000099','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000051',raw,0); raise exception 'missing_fence'; exception when raise_exception then if sqlerrm <> 'fenced' then raise; end if; end;
 begin perform fixture.complete_single(10,'00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000051',decode(repeat('61',65537),'hex'),0); raise exception 'missing_limit'; exception when raise_exception then if sqlerrm <> 'input_limit' then raise; end if; end;
 begin perform fixture.complete_single(10,'00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000051',decode('ff','hex'),0); raise exception 'missing_utf8'; exception when raise_exception then if sqlerrm <> 'invalid_source' then raise; end if; end;
 -- Exactly 65536 raw bytes accepted (after DB protocol has received the bytea).
 perform fixture.complete_single(10,'00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000052',convert_to('{"rows":[]}' || repeat(' ',65536-octet_length('{"rows":[]}')),'UTF8'),0);
 -- PostgreSQL JSONB collapses duplicate keys; direct SQL alone cannot enforce strict JSON parsing.
 perform fixture.complete_single(10,'00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000053',convert_to('{"rows":[{"query":"discarded","clicks":1,"impressions":1,"ctr":0,"position":0}],"rows":[]}','UTF8'),0);
 begin perform fixture.complete_single(10,'00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000054',convert_to('{"rows":[' || repeat('{"query":"x","clicks":1,"impressions":1,"ctr":0,"position":0},',25) || '{"query":"x","clicks":1,"impressions":1,"ctr":0,"position":0}]}','UTF8'),0); raise exception 'missing_row_limit'; exception when raise_exception then if sqlerrm <> 'row_limit' then raise; end if; end;
 a:=fixture.complete_single(10,'00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000051',raw,0);
 b:=fixture.complete_single(10,'00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000051',raw,0);
 if a<>b then raise exception 'retry_changed_id'; end if;
 begin perform fixture.complete_single(10,'00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000051',convert_to('{"rows":[]}','UTF8'),0); raise exception 'missing_conflict'; exception when raise_exception then if sqlerrm <> 'receipt_conflict' then raise; end if; end;
end $$;
reset role;
do $$ begin
 if (select count(*) from fixture.source_single)<>3 or (select count(*) from fixture.projection_single)<>3 then raise exception 'partial_or_duplicate'; end if;
 if exists(select 1 from fixture.source_single s join fixture.projection_single p on p.source_id=s.id where p.projection_rows is distinct from (convert_from(s.source_bytes,'UTF8')::jsonb)->'rows') then raise exception 'source_projection_mismatch'; end if;
 if not exists(select 1 from fixture.source_single s join fixture.projection_single p on p.source_id=s.id where s.receipt='00000000-0000-4000-8000-000000000053' and p.projection_rows='[]'::jsonb) then raise exception 'duplicate_key_collapse_not_observed'; end if;
end $$;
select 'PASS bounded single-input synthetic projection, fencing/rollback/retry and byte limit';
