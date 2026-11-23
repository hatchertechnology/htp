-- Synthetic local experiment, not production SQL or a migration.
\set ON_ERROR_STOP on
create schema lab;
revoke all on schema lab from public;
create role lab_owner nologin noinherit nobypassrls;
create role lab_api login noinherit nobypassrls;
create role lab_anon nologin noinherit nobypassrls;
create role lab_authenticated nologin noinherit nobypassrls;
grant usage on schema lab to lab_owner,lab_api,lab_anon,lab_authenticated;
grant usage on schema extensions to lab_owner;
grant execute on function extensions.hmac(bytea,bytea,text) to lab_owner;
create table lab.signing_key(key bytea not null);
insert into lab.signing_key values (decode(repeat('a1',32),'hex'));
create table lab.sites(id integer primary key,owner uuid not null,host text not null);
create table lab.manifests(snapshot bigint primary key, projection uuid unique not null, site integer not null, host text not null, property text not null, first_day date not null, last_day date not null, retained integer not null default 5000 check(retained between 0 and 5000));
create table lab.rows(projection uuid not null, ordinal integer not null check(ordinal between 0 and 4999), item jsonb not null check(octet_length(item::text)<=1024), primary key(projection,ordinal));
create table lab.rates(subject uuid primary key, bucket bigint not null, amount integer not null);
create table lab.global_rate(singleton boolean primary key default true check(singleton), bucket bigint not null, amount integer not null);
insert into lab.global_rate values(true,0,0);
create table lab.assertion_replays(nonce uuid primary key,expires bigint not null);
create table lab.admissions(nonce uuid primary key,subject uuid not null,site integer not null,property text not null,first_day date not null,last_day date not null,snapshot bigint not null,projection uuid not null,cursor integer not null,lim integer not null,expires bigint not null);
-- These grants and roles are synthetic and exist only inside the disposable container.
grant select on lab.signing_key,lab.sites,lab.manifests,lab.rows to lab_owner;
grant select,insert,update,delete on lab.rates,lab.global_rate,lab.admissions,lab.assertion_replays to lab_owner;
revoke all on all tables in schema lab from public,lab_api,lab_anon,lab_authenticated;
insert into lab.sites select g,('00000000-0000-4000-8000-'||lpad(g::text,12,'0'))::uuid,'www.example.com' from generate_series(1,5) g;
insert into lab.manifests(snapshot,projection,site,host,property,first_day,last_day) select g,('10000000-0000-4000-8000-'||lpad(g::text,12,'0'))::uuid,g,'www.example.com','sc-domain:www.example.com','2026-10-01','2026-10-27' from generate_series(1,5) g;
insert into lab.rows select m.projection,g,jsonb_build_object('query',(select string_agg(md5(g::text||':'||m.site::text||':'||k::text),'' order by k) from generate_series(1,8) k),'clicks',g,'impressions',g+1,'ctr',0.5,'position',1) from lab.manifests m cross join generate_series(0,4999) g;
create function lab.admit(sub uuid, site_id integer, prop text, first_day date, last_day date, snap bigint, proj uuid, cur integer, lim integer, expiry bigint, nonce_id uuid, signature text)
returns text language plpgsql security definer set search_path='' as $$
declare now_sec bigint := floor(extract(epoch from clock_timestamp())); message text; secret bytea; global_count integer; user_count integer; global_bucket bigint; user_bucket bigint;
begin
 if sub is null or site_id is null or prop is null or prop !~ '^sc-domain:[a-z0-9.-]{3,253}$' or first_day is null or last_day is null or last_day<first_day or last_day-first_day>=366 or snap is null or proj is null or cur is null or cur<0 or cur>5000 or lim is null or lim<1 or lim>25 or nonce_id is null or expiry is null or expiry<=now_sec or expiry>now_sec+10 or signature is null or signature !~ '^[0-9a-f]{64}$' then return 'invalid'; end if;
 select key into secret from lab.signing_key;
 message := concat_ws('|','v1',sub::text,site_id::text,prop,to_char(first_day,'YYYY-MM-DD'),to_char(last_day,'YYYY-MM-DD'),snap::text,proj::text,cur::text,lim::text,expiry::text,nonce_id::text);
 -- Fixture-only equality; not constant-time and not a production MAC verifier.
 if encode(extensions.hmac(convert_to(message,'UTF8'),secret,'sha256'),'hex')<>signature then return 'invalid'; end if;
 if not pg_try_advisory_xact_lock(987601,1) then return 'busy'; end if;
 delete from lab.admissions where expires<=now_sec;
 delete from lab.assertion_replays where expires<=now_sec;
 delete from lab.rates where bucket<now_sec-1;
 if (select count(*) from lab.admissions)>=1024 or (select count(*) from lab.assertion_replays)>=1024 or (select count(*) from lab.rates)>=1000 then return 'busy'; end if;
 if exists(select 1 from lab.assertion_replays where nonce=nonce_id) then return 'replay'; end if;
 select bucket,amount into global_bucket,global_count from lab.global_rate where singleton;
 select bucket,amount into user_bucket,user_count from lab.rates where subject=sub;
 if global_bucket=now_sec and global_count>=32 or user_bucket=now_sec and user_count>=8 then return 'rate_limited'; end if;
 update lab.global_rate set bucket=now_sec,amount=case when global_bucket=now_sec then global_count+1 else 1 end where singleton;
 insert into lab.rates(subject,bucket,amount) values(sub,now_sec,1) on conflict(subject) do update set amount=case when lab.rates.bucket=now_sec then lab.rates.amount+1 else 1 end,bucket=now_sec;
 insert into lab.assertion_replays values(nonce_id,expiry);
 insert into lab.admissions values(nonce_id,sub,site_id,prop,first_day,last_day,snap,proj,cur,lim,expiry);
 return 'ok';
end $$;
alter function lab.admit(uuid,integer,text,date,date,bigint,uuid,integer,integer,bigint,uuid,text) owner to lab_owner;
revoke all on function lab.admit(uuid,integer,text,date,date,bigint,uuid,integer,integer,bigint,uuid,text) from public;
grant execute on function lab.admit(uuid,integer,text,date,date,bigint,uuid,integer,integer,bigint,uuid,text) to lab_api;
create function lab.read_once(nonce_id uuid) returns jsonb language plpgsql security definer set search_path='' as $$
declare a lab.admissions%rowtype; slot integer; acquired boolean:=false; result jsonb; item jsonb; candidate jsonb; page_rows jsonb := '[]'::jsonb; examined integer := 0; retained integer;
begin
 select * into a from lab.admissions where nonce=nonce_id;
 if not found or a.expires<=floor(extract(epoch from clock_timestamp())) then return jsonb_build_object('error','invalid'); end if;
 if not pg_try_advisory_xact_lock(987602,hashtext(a.subject::text)) then return jsonb_build_object('error','busy'); end if;
 for slot in 1..4 loop
  if pg_try_advisory_xact_lock(987603,slot) then acquired:=true; exit; end if;
 end loop;
 if not acquired then return jsonb_build_object('error','busy'); end if;
 delete from lab.admissions where nonce=nonce_id returning * into a;
 if not found then return jsonb_build_object('error','invalid'); end if;
 -- Owner, exact binding and the bounded page use one SQL statement snapshot.
 select jsonb_build_object('version','search_queries_v1','snapshot_id',a.snapshot::text,'projection_id',a.projection,'cursor',a.cursor,'rows',p.items,'retained',m.retained,'examined',p.examined,'first_ordinal',p.first_ordinal,'last_ordinal',p.last_ordinal,'has_more',a.cursor+p.examined<m.retained,'next_cursor',case when a.cursor+p.examined<m.retained then a.cursor+p.examined else null end) into result
 from lab.sites s join lab.manifests m on m.site=s.id and m.host=s.host and m.property=a.property and m.first_day=a.first_day and m.last_day=a.last_day and m.snapshot=a.snapshot and m.projection=a.projection
 cross join lateral (select coalesce(jsonb_agg(x.item order by x.ordinal),'[]'::jsonb) as items, count(*)::integer as examined, min(x.ordinal) as first_ordinal, max(x.ordinal) as last_ordinal from (select r.ordinal,r.item from lab.rows r where r.projection=m.projection and r.ordinal>=a.cursor order by r.ordinal limit a.lim) x) p
 where s.id=a.site and s.owner=a.subject;
 if not found then return jsonb_build_object('error','denied'); end if;
 -- Rebuild a bounded prefix; DB text size is a guard, not an HTTP-wire proof.
 retained := (result->>'retained')::integer;
 if (result->>'examined')::integer>0 and ((result->>'first_ordinal')::integer<>a.cursor or (result->>'last_ordinal')::integer<>a.cursor+(result->>'examined')::integer-1) then return jsonb_build_object('error','projection_incomplete'); end if;
 for item in select value from jsonb_array_elements(result->'rows') loop
   candidate := jsonb_build_object('version','search_queries_v1','snapshot_id',a.snapshot::text,'projection_id',a.projection,'cursor',a.cursor,'rows',page_rows || jsonb_build_array(item),'retained',retained,'examined',examined+1,'has_more',a.cursor+examined+1<retained,'next_cursor',case when a.cursor+examined+1<retained then a.cursor+examined+1 else null end);
   if octet_length(convert_to(candidate::text,'UTF8'))>16383 then exit; end if;
   page_rows := page_rows || jsonb_build_array(item); examined := examined+1;
 end loop;
 result := jsonb_build_object('version','search_queries_v1','snapshot_id',a.snapshot::text,'projection_id',a.projection,'cursor',a.cursor,'rows',page_rows,'retained',retained,'examined',examined,'has_more',a.cursor+examined<retained,'next_cursor',case when a.cursor+examined<retained then a.cursor+examined else null end);
 if octet_length(convert_to(result::text,'UTF8'))>16383 or (examined=0 and a.cursor<retained) then return jsonb_build_object('error','projection_incomplete'); end if;
 return result;
end $$;
alter function lab.read_once(uuid) owner to lab_owner;
revoke all on function lab.read_once(uuid) from public;
grant execute on function lab.read_once(uuid) to lab_api;
do $$ begin
 if has_function_privilege('lab_anon','lab.admit(uuid,integer,text,date,date,bigint,uuid,integer,integer,bigint,uuid,text)','execute') or has_function_privilege('lab_authenticated','lab.admit(uuid,integer,text,date,date,bigint,uuid,integer,integer,bigint,uuid,text)','execute') or has_function_privilege('lab_anon','lab.read_once(uuid)','execute') or has_function_privilege('lab_authenticated','lab.read_once(uuid)','execute') or has_table_privilege('lab_api','lab.signing_key','select') or has_table_privilege('lab_api','lab.rows','select') or exists(select 1 from pg_auth_members where member='lab_api'::regrole) then raise exception 'unexpected privilege'; end if;
end $$;
set session authorization lab_api;
do $$ begin
 begin execute 'set role lab_owner'; raise exception 'unexpected_role_switch'; exception when insufficient_privilege then null; end;
end $$;
reset session authorization;
select 'PASS fixture seeded five owners with 5000 bounded rows each; scoped ACLs';
