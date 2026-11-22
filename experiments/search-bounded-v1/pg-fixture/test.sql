-- Synthetic disposable database only. This is not a migration or production SQL.
\set ON_ERROR_STOP on
create role fixture_owner nologin noinherit nobypassrls;
create role fixture_read login noinherit nobypassrls;
create role fixture_completion login noinherit nobypassrls;
create role fixture_anon nologin noinherit nobypassrls;
create role fixture_authenticated nologin noinherit nobypassrls;
create role fixture_service nologin noinherit nobypassrls;
create role fixture_no_policy nologin noinherit nobypassrls;
create schema fixture;
revoke all on schema fixture from public;
grant usage on schema fixture to fixture_owner, fixture_read, fixture_completion, fixture_anon, fixture_authenticated, fixture_service, fixture_no_policy;
create table fixture.unrelated(secret text);
create table fixture.sites(id integer primary key, owner_id uuid not null, host text not null);
create table fixture.jobs(id integer primary key, site_id integer references fixture.sites(id), host text not null, property text not null, lease uuid not null, generation uuid not null);
create table fixture.sources(id bigint generated always as identity primary key, job_id integer references fixture.jobs(id), receipt uuid unique not null, raw_value text not null);
create table fixture.projections(source_id bigint primary key references fixture.sources(id) on delete cascade, projection_id uuid unique not null, payload text not null check(octet_length(payload) <= 1024));
alter table fixture.sites enable row level security;
alter table fixture.jobs enable row level security;
alter table fixture.sources enable row level security;
alter table fixture.projections enable row level security;
create policy sites_owner on fixture.sites to fixture_owner using (true) with check (true);
create policy jobs_owner on fixture.jobs to fixture_owner using (true) with check (true);
create policy sources_owner on fixture.sources to fixture_owner using (true) with check (true);
create policy projections_owner on fixture.projections to fixture_owner using (true) with check (true);
grant select on fixture.sites,fixture.jobs,fixture.sources,fixture.projections to fixture_owner;
grant select on fixture.sites to fixture_no_policy;
grant insert on fixture.sources,fixture.projections to fixture_owner;
grant update on fixture.jobs to fixture_owner;
grant usage,select on sequence fixture.sources_id_seq to fixture_owner;
insert into fixture.sites values (1,'00000000-0000-4000-8000-000000000001','www.example.com');
insert into fixture.jobs values (10,1,'www.example.com','sc-domain:www.example.com','00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020');
create function fixture.read_projection(subject uuid, site integer, prop text, pin bigint, version uuid)
returns text language sql security definer set search_path='' as $$
 select p.payload from fixture.sites w
 join fixture.jobs j on j.site_id=w.id and j.host=w.host and j.property=prop
 join fixture.sources s on s.job_id=j.id and s.id=pin
 join fixture.projections p on p.source_id=s.id and p.projection_id=version
 where w.id=site and w.owner_id=subject
$$;
alter function fixture.read_projection(uuid,integer,text,bigint,uuid) owner to fixture_owner;
revoke all on function fixture.read_projection(uuid,integer,text,bigint,uuid) from public;
grant execute on function fixture.read_projection(uuid,integer,text,bigint,uuid) to fixture_read;
-- The raw/projection correspondence is deliberately NOT validated by this toy.
create function fixture.complete(job integer, requested_lease uuid, requested_generation uuid, receipt_id uuid, projection_id uuid, data text, fail_after_source boolean default false)
returns bigint language plpgsql security definer set search_path='' as $$
declare j fixture.jobs%rowtype; prior bigint; saved bigint;
begin
 select * into j from fixture.jobs where id=job for update;
 if not found or j.lease is distinct from requested_lease or j.generation is distinct from requested_generation or not exists(select 1 from fixture.sites w where w.id=j.site_id and w.host=j.host) then raise exception 'fenced'; end if;
 select s.id into prior from fixture.sources s join fixture.projections p on p.source_id=s.id where s.receipt=receipt_id and s.job_id=job and p.projection_id=complete.projection_id and p.payload=complete.data;
 if prior is not null then return prior; end if;
 if exists(select 1 from fixture.sources where receipt=receipt_id) then raise exception 'receipt_conflict'; end if;
 insert into fixture.sources(job_id,receipt,raw_value) values(job,receipt_id,'synthetic-source-not-equal-to-projection') returning id into saved;
 if fail_after_source then raise exception 'synthetic rollback'; end if;
 insert into fixture.projections(source_id,projection_id,payload) values(saved,projection_id,data);
 return saved;
end $$;
alter function fixture.complete(integer,uuid,uuid,uuid,uuid,text,boolean) owner to fixture_owner;
revoke all on function fixture.complete(integer,uuid,uuid,uuid,uuid,text,boolean) from public;
grant execute on function fixture.complete(integer,uuid,uuid,uuid,uuid,text,boolean) to fixture_completion;
-- Effective privileges include PUBLIC and inherited role access, not only ACL text.
do $$ begin
 if has_function_privilege('fixture_anon','fixture.read_projection(uuid,integer,text,bigint,uuid)','execute') or has_function_privilege('fixture_authenticated','fixture.read_projection(uuid,integer,text,bigint,uuid)','execute') or has_function_privilege('fixture_completion','fixture.read_projection(uuid,integer,text,bigint,uuid)','execute') or has_function_privilege('fixture_service','fixture.read_projection(uuid,integer,text,bigint,uuid)','execute') or has_function_privilege('fixture_read','fixture.complete(integer,uuid,uuid,uuid,uuid,text,boolean)','execute') or has_function_privilege('fixture_anon','fixture.complete(integer,uuid,uuid,uuid,uuid,text,boolean)','execute') or has_function_privilege('fixture_authenticated','fixture.complete(integer,uuid,uuid,uuid,uuid,text,boolean)','execute') or has_function_privilege('fixture_service','fixture.complete(integer,uuid,uuid,uuid,uuid,text,boolean)','execute') then raise exception 'unexpected cross-role execute'; end if;
 if has_table_privilege('fixture_read','fixture.unrelated','select') or has_table_privilege('fixture_read','fixture.projections','select') or has_table_privilege('fixture_completion','fixture.sources','insert') then raise exception 'unexpected direct table access'; end if;
 if not has_function_privilege('fixture_read','fixture.read_projection(uuid,integer,text,bigint,uuid)','execute') or not has_function_privilege('fixture_completion','fixture.complete(integer,uuid,uuid,uuid,uuid,text,boolean)','execute') then raise exception 'missing scoped execute'; end if;
 if exists(select 1 from pg_auth_members where member in ('fixture_read'::regrole,'fixture_completion'::regrole,'fixture_owner'::regrole)) then raise exception 'unexpected role membership'; end if;
 if exists(select 1 from pg_roles where rolname in ('fixture_owner','fixture_read','fixture_completion') and (rolsuper or rolbypassrls or rolinherit)) then raise exception 'unexpected role powers'; end if;
 if (select count(*) from pg_class where oid in ('fixture.sites'::regclass,'fixture.jobs'::regclass,'fixture.sources'::regclass,'fixture.projections'::regclass) and relrowsecurity) <> 4 then raise exception 'RLS missing'; end if;
end $$;
set role fixture_no_policy;
do $$ begin if (select count(*) from fixture.sites) <> 0 then raise exception 'RLS did not deny role lacking policy'; end if; end $$;
reset role;
set session authorization fixture_read;
do $$ begin
 begin execute 'set role fixture_owner'; raise exception 'SET ROLE unexpectedly worked'; exception when insufficient_privilege then null; end;
end $$;
reset session authorization;
set role fixture_authenticated;
do $$ begin
 begin perform fixture.read_projection('00000000-0000-4000-8000-000000000001',1,'sc-domain:www.example.com',1,'00000000-0000-4000-8000-000000000040'); raise exception 'direct bearer execute unexpectedly worked';
 exception when insufficient_privilege then null; end;
end $$;
reset role;
set role fixture_completion;
do $$ declare a bigint; b bigint; begin
 begin perform fixture.complete(10,'00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000030','00000000-0000-4000-8000-000000000040','first',true); raise exception 'rollback failed'; exception when raise_exception then if sqlerrm <> 'synthetic rollback' then raise; end if; end;
 begin perform fixture.complete(10,'00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000099','00000000-0000-4000-8000-000000000030','00000000-0000-4000-8000-000000000040','first',false); raise exception 'generation fencing failed'; exception when raise_exception then if sqlerrm <> 'fenced' then raise; end if; end;
 begin perform fixture.complete(10,'00000000-0000-4000-8000-000000000099','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000030','00000000-0000-4000-8000-000000000040','first',false); raise exception 'fencing failed'; exception when raise_exception then if sqlerrm <> 'fenced' then raise; end if; end;
 a:=fixture.complete(10,'00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000030','00000000-0000-4000-8000-000000000040','first',false);
 b:=fixture.complete(10,'00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000030','00000000-0000-4000-8000-000000000040','first',false);
 if a<>b then raise exception 'retry changed identity'; end if;
 begin perform fixture.complete(10,'00000000-0000-4000-8000-000000000010','00000000-0000-4000-8000-000000000020','00000000-0000-4000-8000-000000000030','00000000-0000-4000-8000-000000000040','changed',false); raise exception 'conflict missing'; exception when raise_exception then if sqlerrm <> 'receipt_conflict' then raise; end if; end;
end $$;
reset role;
do $$ begin
 if (select count(*) from fixture.sources)<>1 or (select count(*) from fixture.projections)<>1 then raise exception 'partial or duplicate completion'; end if;
 if not exists(select 1 from fixture.sources s join fixture.projections p on p.source_id=s.id where s.raw_value<>p.payload) then raise exception 'equality gap demonstration failed'; end if;
end $$;
-- No role credentials or external connection; prove reader can assert an arbitrary subject.
do $$ declare source_id bigint; v text; begin select id into source_id from fixture.sources; set local role fixture_read;
 v:=fixture.read_projection('00000000-0000-4000-8000-000000000001',1,'sc-domain:www.example.com',source_id,'00000000-0000-4000-8000-000000000040'); if v is distinct from 'first' then raise exception 'owner read failed'; end if;
 v:=fixture.read_projection('00000000-0000-4000-8000-000000000002',1,'sc-domain:www.example.com',source_id,'00000000-0000-4000-8000-000000000040'); if v is not null then raise exception 'nonowner exposed'; end if;
 -- A compromised reader credential can deliberately pass the owner's subject: same result as owner.
 v:=fixture.read_projection('00000000-0000-4000-8000-000000000001',1,'sc-domain:www.example.com',source_id,'00000000-0000-4000-8000-000000000040'); if v is distinct from 'first' then raise exception 'forgery demonstration failed'; end if;
 v:=fixture.read_projection('00000000-0000-4000-8000-000000000001',1,'sc-domain:www.example.com',source_id,'00000000-0000-4000-8000-000000000041'); if v is not null then raise exception 'wrong pin exposed'; end if;
end $$;
-- Renaming the website invalidates host-bound reads; no claim about source UPDATE.
update fixture.sites set host='new.example.com' where id=1;
do $$ declare source_id bigint; v text; begin select id into source_id from fixture.sources; set local role fixture_read;
 v:=fixture.read_projection('00000000-0000-4000-8000-000000000001',1,'sc-domain:www.example.com',source_id,'00000000-0000-4000-8000-000000000040'); if v is not null then raise exception 'renamed host exposed'; end if;
end $$;
update fixture.sites set host='www.example.com' where id=1;
-- Source deletion cascades projection and pinned read is unavailable.
do $$ declare source_id bigint; v text; begin select id into source_id from fixture.sources; delete from fixture.sources where id=source_id;
 if exists(select 1 from fixture.projections) then raise exception 'delete invalidation failed'; end if;
 set local role fixture_read;
 v:=fixture.read_projection('00000000-0000-4000-8000-000000000001',1,'sc-domain:www.example.com',source_id,'00000000-0000-4000-8000-000000000040'); if v is not null then raise exception 'deleted source exposed'; end if;
end $$;
select 'PASS synthetic ACL/RLS, forged subject and source mismatch demonstrated, fencing/rollback/retry and delete invalidation';
