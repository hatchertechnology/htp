-- S14 native receipt/proof persistence + authorized read — disposable prototype.
--
-- This is NOT a production migration and is NOT applied to any shared or hosted
-- database. It is loaded into a throwaway, network-disabled PostgreSQL 17
-- container by scripts/s14-native-receipts/run.sh. Synthetic stand-ins for the
-- existing public.websites / seosmith_bindings / seosmith_audits tables keep the
-- shape of the deployed objects; the schema-4 columns are the uncommitted
-- extension this experiment needs. Nothing here is registered with PostgREST,
-- the API, a receiver crate or a shared library.
--
-- Design source: coordination/tasks/wave1-s14-worker-api-plan-r2.md and
-- wave1-s14-worker-api-decision-r2.md. Principal/operation boundaries follow
-- crates/s14-receiver/src/roles.rs (Ingress: preflight/commit/release,
-- ProofWriter: persist proof, CommitOwner: direct schema4 insert identity,
-- Operator: activation, GuardOwner: row-lock helpers, anon/authenticated/
-- service_role: denied).

begin;

-- ---------------------------------------------------------------------------
-- 0. Synthetic Supabase-compatible JWT claim helpers (test-only).
-- ---------------------------------------------------------------------------
create schema if not exists auth;
create or replace function auth.jwt() returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
$$;
create or replace function auth.uid() returns uuid
language sql stable set search_path = '' as $$
  select nullif(auth.jwt() ->> 'sub', '')::uuid
$$;
grant execute on function auth.jwt(), auth.uid() to public;

-- ---------------------------------------------------------------------------
-- 1. Proposed NOLOGIN/LOGIN principals. No memberships, no BYPASSRLS.
-- ---------------------------------------------------------------------------
create role htp_s14_ingress       login connection limit 1 noinherit nosuperuser nobypassrls nocreatedb nocreaterole noreplication;
create role htp_s14_proof_writer  login connection limit 1 noinherit nosuperuser nobypassrls nocreatedb nocreaterole noreplication;
create role htp_s14_commit_owner  nologin                    noinherit nosuperuser nobypassrls nocreatedb nocreaterole noreplication;
create role htp_s14_proof_owner   nologin                    noinherit nosuperuser nobypassrls nocreatedb nocreaterole noreplication;
create role htp_s14_guard_owner   nologin                    noinherit nosuperuser nobypassrls nocreatedb nocreaterole noreplication;
create role htp_s14_operator      nologin                    noinherit nosuperuser nobypassrls nocreatedb nocreaterole noreplication;

-- Unexposed private schema, owned by the operator. PUBLIC gets nothing.
create schema htp_s14_private authorization htp_s14_operator;
revoke all on schema htp_s14_private from public;

-- ---------------------------------------------------------------------------
-- 2. Synthetic base tables (shape of the deployed objects).
-- ---------------------------------------------------------------------------
create table public.websites (
  id       uuid primary key,
  owner_id uuid not null,
  fqdn     text not null
);

create table public.seosmith_bindings (
  website_id   uuid primary key references public.websites(id) on delete cascade,
  token_sha256 text not null unique check (token_sha256 ~ '^[a-f0-9]{64}$'),
  generation   bigint not null default 1 check (generation > 0),
  enabled      boolean not null default true
);

-- Schema-4 extension columns are synthetic and only exist in this disposable
-- database. raw_report holds the exact submitted bytes; sha256 is the digest of
-- those bytes; summary/summary_sha256 are the bounded canonical summary bound by
-- the proof. validation_* and wire/profile fields are immutable provenance.
create table public.seosmith_audits (
  delivery_id         uuid primary key,
  website_id          uuid not null references public.websites(id) on delete cascade,
  fqdn                text not null,
  generation          bigint not null,
  sha256              text not null check (sha256 ~ '^[a-f0-9]{64}$'),
  received_at         timestamptz not null default now(),
  report              jsonb not null,
  schema_version      text not null default '1',
  raw_report          text,
  raw_bytes           integer,
  validation_revision integer,
  validator_build     text,
  wire_version        text,
  url_profile         text,
  catalog_version     text,
  summary             text,
  summary_sha256      text,
  ingestion_source    text not null default 'worker'
);

-- Private proof / admission state, owned by the operator.
create table htp_s14_private.gates (
  name    text primary key,
  enabled boolean not null
);

create table htp_s14_private.revisions (
  revision integer not null,
  profile  text not null,
  approved boolean not null,
  revoked  boolean not null default false,
  primary key (revision, profile)
);

create table htp_s14_private.pending_proofs (
  proof_id           uuid primary key default gen_random_uuid(),
  delivery_id        uuid not null,
  website_id         uuid not null,
  generation         bigint not null,
  fqdn               text not null,
  raw_sha256         text not null check (raw_sha256 ~ '^[a-f0-9]{64}$'),
  raw_bytes          bigint not null check (raw_bytes >= 0),
  wire_version       text not null,
  catalog_version    text not null,
  url_profile        text not null,
  validator_revision integer not null,
  validator_build    text not null,
  summary            text not null,
  summary_sha256     text not null check (summary_sha256 ~ '^[a-f0-9]{64}$'),
  created_at         timestamptz not null default clock_timestamp(),
  expires_at         timestamptz not null
);
create unique index pending_proofs_scoped
  on htp_s14_private.pending_proofs
  (delivery_id, website_id, generation, fqdn, raw_sha256, raw_bytes, wire_version,
   catalog_version, url_profile, validator_revision, validator_build, summary_sha256);

alter table public.websites            owner to htp_s14_operator;
alter table public.seosmith_bindings   owner to htp_s14_operator;
alter table public.seosmith_audits     owner to htp_s14_operator;
alter table htp_s14_private.gates      owner to htp_s14_operator;
alter table htp_s14_private.revisions  owner to htp_s14_operator;
alter table htp_s14_private.pending_proofs owner to htp_s14_operator;

-- ---------------------------------------------------------------------------
-- 3. Row-level security. A non-table-owner, NOBYPASSRLS SECURITY DEFINER
--    function does not bypass these policies, so each new NOLOGIN owner needs
--    an explicit, narrowly targeted policy (review B1).
-- ---------------------------------------------------------------------------
alter table public.websites           enable row level security;
alter table public.seosmith_bindings  enable row level security;
alter table public.seosmith_audits    enable row level security;
alter table htp_s14_private.gates     enable row level security;
alter table htp_s14_private.revisions enable row level security;
alter table htp_s14_private.pending_proofs enable row level security;

-- Base scope reads for the NOLOGIN owners only. anon/authenticated/service_role
-- get no policy and no table privilege.
create policy s14_guard_websites      on public.websites          for select to htp_s14_guard_owner  using (true);
-- Row-locking SELECT (FOR SHARE) is filtered by the UPDATE policy under RLS.
-- using(true) permits the lock; with check(false) makes any real UPDATE fail.
create policy s14_guard_websites_lock on public.websites          for update to htp_s14_guard_owner  using (true) with check (false);
create policy s14_proof_websites      on public.websites          for select to htp_s14_proof_owner  using (true);
create policy s14_commit_websites     on public.websites          for select to htp_s14_commit_owner using (true);
create policy s14_guard_bindings      on public.seosmith_bindings for select to htp_s14_guard_owner  using (true);
create policy s14_guard_bindings_lock on public.seosmith_bindings for update to htp_s14_guard_owner  using (true) with check (false);
create policy s14_proof_bindings      on public.seosmith_bindings for select to htp_s14_proof_owner  using (true);
create policy s14_commit_bindings     on public.seosmith_bindings for select to htp_s14_commit_owner using (true);
create policy s14_guard_audits        on public.seosmith_audits   for select to htp_s14_guard_owner  using (true);
create policy s14_commit_audits_read  on public.seosmith_audits   for select to htp_s14_commit_owner using (true);
create policy s14_commit_audits_write on public.seosmith_audits   for insert to htp_s14_commit_owner with check (true);

-- Private proof lazy quota reads/writes. Row locks on gate/revision rows are
-- performed by guard helpers that own the UPDATE privilege; there is no UPDATE
-- policy, so no role can actually mutate these through a statement.
create policy s14_guard_gates_read  on htp_s14_private.gates     for select to htp_s14_guard_owner using (true);
create policy s14_guard_gates_lock  on htp_s14_private.gates     for update to htp_s14_guard_owner using (true) with check (false);
create policy s14_proof_gates_read  on htp_s14_private.gates     for select to htp_s14_proof_owner using (true);
create policy s14_guard_rev_read    on htp_s14_private.revisions for select to htp_s14_guard_owner using (true);
create policy s14_guard_rev_lock    on htp_s14_private.revisions for update to htp_s14_guard_owner using (true) with check (false);
create policy s14_proof_rev_read    on htp_s14_private.revisions for select to htp_s14_proof_owner using (true);
create policy s14_proof_pending_read on htp_s14_private.pending_proofs for select to htp_s14_proof_owner using (true);
create policy s14_proof_pending_ins  on htp_s14_private.pending_proofs for insert to htp_s14_proof_owner with check (true);
-- Bounded expired-proof refresh: the proof owner may refresh the timestamps of
-- an existing scoped row (never arbitrary columns, enforced by column grant).
create policy s14_proof_pending_refresh on htp_s14_private.pending_proofs for update to htp_s14_proof_owner using (true) with check (true);
create policy s14_commit_pending_read on htp_s14_private.pending_proofs for select to htp_s14_commit_owner using (true);
create policy s14_commit_pending_del  on htp_s14_private.pending_proofs for delete to htp_s14_commit_owner using (true);

-- ---------------------------------------------------------------------------
-- 4. Table privileges. Only the named owners; no direct DML for API roles.
-- ---------------------------------------------------------------------------
grant usage on schema htp_s14_private
  to htp_s14_ingress, htp_s14_proof_writer, htp_s14_commit_owner,
     htp_s14_proof_owner, htp_s14_guard_owner, htp_s14_operator;
-- The read definer calls auth.uid()/auth.jwt() under the existing owner path.
grant usage on schema auth to htp_s14_operator;

grant select on public.websites          to htp_s14_guard_owner, htp_s14_proof_owner, htp_s14_commit_owner;
grant select on public.seosmith_bindings to htp_s14_guard_owner, htp_s14_proof_owner, htp_s14_commit_owner;
grant select, insert on public.seosmith_audits to htp_s14_commit_owner;
grant select on public.seosmith_audits   to htp_s14_guard_owner;

-- Column-level UPDATE is enough for SELECT ... FOR SHARE (verified PG17); the
-- helpers never issue UPDATE and there is no UPDATE policy, so no mutation is
-- possible through this grant.
grant update (enabled, generation, website_id) on public.seosmith_bindings to htp_s14_guard_owner;
grant update (id, owner_id, fqdn)               on public.websites          to htp_s14_guard_owner;
grant select, update on htp_s14_private.gates     to htp_s14_guard_owner;
grant select, update on htp_s14_private.revisions to htp_s14_guard_owner;
grant select on htp_s14_private.gates     to htp_s14_proof_owner;
grant select on htp_s14_private.revisions to htp_s14_proof_owner;
grant select, insert on htp_s14_private.pending_proofs to htp_s14_proof_owner;
grant update (created_at, expires_at) on htp_s14_private.pending_proofs to htp_s14_proof_owner;
grant select, delete on htp_s14_private.pending_proofs to htp_s14_commit_owner;

-- ---------------------------------------------------------------------------
-- 5. (reserved) The canonical summary is produced by the Rust receiver
--    (summary version 5) and handled here as opaque bounded bytes. SQL does not
--    re-derive or reorder it: it only enforces the 16 KiB ceiling and the
--    digest over the exact submitted bytes.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- 6. Guard helpers (row-lock scope/admission only; no mutation).
-- ---------------------------------------------------------------------------
create function htp_s14_private.guard_lock_scope(p_token text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  token_hash text;
  b record;
  w record;
begin
  if p_token is null or length(p_token) < 32 then
    raise exception 'invalid_worker' using errcode = '42501';
  end if;
  token_hash := encode(sha256(convert_to(p_token, 'UTF8')), 'hex');
  select bnd.website_id, bnd.generation
    into b
    from public.seosmith_bindings bnd
    where bnd.token_sha256 = token_hash and bnd.enabled
    for share;
  if not found then
    raise exception 'invalid_worker' using errcode = '42501';
  end if;
  select wb.id, wb.fqdn
    into w
    from public.websites wb
    where wb.id = b.website_id
    for share;
  if not found then
    raise exception 'invalid_worker' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'website_id', b.website_id,
    'generation', b.generation,
    'fqdn', w.fqdn
  );
end $$;

-- Lock admission state, then the exact (revision, profile) tuple the proof was
-- minted for. The tuple is passed in by commit_worker_v1 after it reads the
-- proof, so approving/revoking a different tuple cannot admit or deny this one.
create function htp_s14_private.guard_lock_admission(p_revision integer, p_profile text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  g record;
  r record;
begin
  if p_revision is null or p_profile is null then
    raise exception 'revision_not_allowed' using errcode = '42501';
  end if;
  select gg.enabled into g
    from htp_s14_private.gates gg
    where gg.name = 'new_admission'
    for share;
  if not found then
    raise exception 'new_admission_disabled' using errcode = '42501';
  end if;
  select rr.approved, rr.revoked into r
    from htp_s14_private.revisions rr
    where rr.revision = p_revision and rr.profile = p_profile
    for share;
  if not found then
    raise exception 'revision_not_allowed' using errcode = '42501';
  end if;
  return jsonb_build_object('new_admission', g.enabled, 'approved', r.approved, 'revoked', r.revoked);
end $$;

-- ---------------------------------------------------------------------------
-- 7. Ingress slot + preflight. Exclusive session advisory lock (distinct
--    namespace from the UUID xact locks). Released on auth failure.
-- ---------------------------------------------------------------------------
create function htp_s14_private.acquire_worker_slot_preflight(p_token text, p_delivery_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  slot_key bigint := hashtextextended('htp-s14-worker-slot-v1', 0);
  token_hash text;
  b record;
  w record;
  gate_on boolean;
begin
  if p_token is null or length(p_token) < 32 or p_delivery_id is null then
    raise exception 'invalid_worker' using errcode = '42501';
  end if;
  token_hash := encode(sha256(convert_to(p_token, 'UTF8')), 'hex');
  -- Authenticate first so an invalid worker never takes or briefly holds the
  -- exclusive slot (review B5).
  select bnd.website_id, bnd.generation
    into b
    from public.seosmith_bindings bnd
    where bnd.token_sha256 = token_hash and bnd.enabled;
  if not found then
    raise exception 'invalid_worker' using errcode = '42501';
  end if;
  select wb.fqdn into w from public.websites wb where wb.id = b.website_id;
  if not found or w.fqdn is null then
    raise exception 'invalid_worker' using errcode = '42501';
  end if;
  -- Acquire at most one hold per session. Repeated preflight in the same
  -- backend must not stack holds that a single release cannot drop (review F5).
  if not exists (
    select 1 from pg_locks l
    where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted and l.objsubid = 1
      and l.classid = ((slot_key >> 32) & 4294967295)::oid
      and l.objid   = (slot_key & 4294967295)::oid
  ) then
    if not pg_try_advisory_lock(slot_key) then
      raise exception 'worker_busy' using errcode = '53000';
    end if;
  end if;
  select gg.enabled into gate_on from htp_s14_private.gates gg where gg.name = 'new_admission';
  return jsonb_build_object(
    'website_id', b.website_id,
    'generation', b.generation,
    'fqdn', w.fqdn,
    'retry_candidate', exists(
      select 1 from public.seosmith_audits a
      where a.delivery_id = p_delivery_id and a.website_id = b.website_id),
    'new_admission', coalesce(gate_on, false)
  );
end $$;

-- Release every hold this session has on the slot, so a pre-1.0 re-entrant
-- preflight cannot leak a hold until backend exit. Returns true iff at least
-- one hold was actually released.
create function htp_s14_private.release_worker_slot()
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  slot_key bigint := hashtextextended('htp-s14-worker-slot-v1', 0);
  released integer := 0;
begin
  -- PostgreSQL reports one pg_locks row per session/key even when a session
  -- acquired the same advisory lock more than once; the extra acquisitions are
  -- an internal count. Recheck presence after each successful unlock so every
  -- reentrant hold is drained without unlocking an empty slot (review R2).
  while exists (
    select 1 from pg_locks l
    where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted and l.objsubid = 1
      and l.classid = ((slot_key >> 32) & 4294967295)::oid
      and l.objid   = (slot_key & 4294967295)::oid
  ) loop
    if not pg_advisory_unlock(slot_key) then
      exit;
    end if;
    released := released + 1;
  end loop;
  return released > 0;
end $$;

-- ---------------------------------------------------------------------------
-- 8. Proof writer. Versioned, metadata-only, bounded, idempotent for an
--    identical unexpired scoped tuple, never silently extends expiry.
-- ---------------------------------------------------------------------------
create function htp_s14_private.persist_proof_v1(p_context jsonb, p_summary text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  ctx jsonb := p_context;
  s_sha text;
  existing record;
  existing_found boolean;
  binding_pending integer;
  global_pending integer;
  new_id uuid;
  new_exp timestamptz;
begin
  if ctx is null or jsonb_typeof(ctx) <> 'object' then
    raise exception 'invalid_proof_context' using errcode = '22023';
  end if;
  if ctx->>'delivery_id' is null or ctx->>'website_id' is null or ctx->>'generation' is null
     or ctx->>'fqdn' is null or ctx->>'raw_sha256' is null or ctx->>'raw_bytes' is null
     or ctx->>'wire_version' is null or ctx->>'catalog_version' is null or ctx->>'url_profile' is null
     or ctx->>'validator_revision' is null or ctx->>'validator_build' is null
     or ctx->>'summary_sha256' is null then
    raise exception 'invalid_proof_context' using errcode = '22023';
  end if;
  if ctx->>'raw_sha256' !~ '^[a-f0-9]{64}$' or ctx->>'summary_sha256' !~ '^[a-f0-9]{64}$'
     or ctx->>'generation' !~ '^[1-9][0-9]*$' or ctx->>'raw_bytes' !~ '^[0-9]+$'
     or ctx->>'validator_revision' !~ '^[1-9][0-9]*$' then
    raise exception 'invalid_proof_context' using errcode = '22023';
  end if;
  if p_summary is null or octet_length(p_summary) < 2 or octet_length(p_summary) > 16384 then
    raise exception 'invalid_proof_summary' using errcode = '22023';
  end if;
  s_sha := encode(sha256(convert_to(p_summary, 'UTF8')), 'hex');
  if ctx->>'summary_sha256' is distinct from s_sha then
    raise exception 'summary_mismatch' using errcode = '22023';
  end if;
  -- Context must exist and be enabled; caller cannot invent a scope.
  if not exists (
    select 1
    from public.seosmith_bindings bnd
    join public.websites wb on wb.id = bnd.website_id
    where bnd.website_id = (ctx->>'website_id')::uuid
      and bnd.generation = (ctx->>'generation')::bigint
      and bnd.enabled
      and wb.fqdn = ctx->>'fqdn'
  ) then
    raise exception 'proof_scope_mismatch' using errcode = '42501';
  end if;
  -- Approved, unrevoked revision/profile tuple.
  if not exists (
    select 1 from htp_s14_private.revisions rr
    where rr.revision = (ctx->>'validator_revision')::integer
      and rr.profile = ctx->>'url_profile'
      and rr.approved and not rr.revoked
  ) then
    raise exception 'revision_not_allowed' using errcode = '42501';
  end if;
  -- Identical scoped tuple, whether or not it has expired. An unexpired row is
  -- reused without extending its expiry. An expired row is refreshed in place
  -- (new created_at/expires_at only, same tuple and proof_id) only when the
  -- live pending caps still admit it; reviving a row is an admission just like
  -- inserting a new one. This is bounded by the unique scoped index and the
  -- same 2-per-binding / 8-global live counts (review R1).
  select * into existing
    from htp_s14_private.pending_proofs pp
    where pp.delivery_id        = (ctx->>'delivery_id')::uuid
      and pp.website_id         = (ctx->>'website_id')::uuid
      and pp.generation         = (ctx->>'generation')::bigint
      and pp.fqdn               = ctx->>'fqdn'
      and pp.raw_sha256         = ctx->>'raw_sha256'
      and pp.raw_bytes          = (ctx->>'raw_bytes')::bigint
      and pp.wire_version       = ctx->>'wire_version'
      and pp.catalog_version    = ctx->>'catalog_version'
      and pp.url_profile        = ctx->>'url_profile'
      and pp.validator_revision = (ctx->>'validator_revision')::integer
      and pp.validator_build    = ctx->>'validator_build'
      and pp.summary_sha256     = ctx->>'summary_sha256';
  existing_found := found;
  if existing_found then
    if existing.expires_at > clock_timestamp() then
      return jsonb_build_object('proof_id', existing.proof_id, 'expires_at', existing.expires_at, 'reused', true);
    end if;
  end if;
  select count(*) into binding_pending
    from htp_s14_private.pending_proofs pp
    where pp.website_id = (ctx->>'website_id')::uuid and pp.expires_at > clock_timestamp();
  if binding_pending >= 2 then
    raise exception 'proof_quota_binding' using errcode = '53400';
  end if;
  select count(*) into global_pending
    from htp_s14_private.pending_proofs pp where pp.expires_at > clock_timestamp();
  if global_pending >= 8 then
    raise exception 'proof_quota_global' using errcode = '53400';
  end if;
  if existing_found then
    update htp_s14_private.pending_proofs pp
      set created_at = clock_timestamp(),
          expires_at = clock_timestamp() + interval '300 seconds'
      where pp.proof_id = existing.proof_id
      returning pp.proof_id, pp.expires_at into new_id, new_exp;
    return jsonb_build_object('proof_id', new_id, 'expires_at', new_exp, 'reused', false, 'refreshed', true);
  end if;
  new_exp := clock_timestamp() + interval '300 seconds';
  insert into htp_s14_private.pending_proofs (
    delivery_id, website_id, generation, fqdn, raw_sha256, raw_bytes,
    wire_version, catalog_version, url_profile, validator_revision,
    validator_build, summary, summary_sha256, expires_at)
  values (
    (ctx->>'delivery_id')::uuid, (ctx->>'website_id')::uuid, (ctx->>'generation')::bigint,
    ctx->>'fqdn', ctx->>'raw_sha256', (ctx->>'raw_bytes')::bigint,
    ctx->>'wire_version', ctx->>'catalog_version', ctx->>'url_profile',
    (ctx->>'validator_revision')::integer, ctx->>'validator_build',
    p_summary, s_sha, new_exp)
  returning proof_id, expires_at into new_id, new_exp;
  return jsonb_build_object('proof_id', new_id, 'expires_at', new_exp, 'reused', false);
end $$;

-- ---------------------------------------------------------------------------
-- 9. Commit. Final auth/scope under row locks, committed-retry first, then
--    gate/revision locks, proof consumption and insert under the dedicated
--    execution identity.
-- ---------------------------------------------------------------------------
create function htp_s14_private.commit_worker_v1(
  p_token text, p_delivery_id uuid, p_raw_sha text, p_raw_report text,
  p_proof_id uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  slot_key bigint := hashtextextended('htp-s14-worker-slot-v1', 0);
  sc jsonb;
  raw jsonb;
  computed_sha text;
  old public.seosmith_audits;
  proof htp_s14_private.pending_proofs;
  adm jsonb;
begin
  if p_token is null or length(p_token) < 32 or p_delivery_id is null or p_raw_report is null then
    raise exception 'invalid_delivery' using errcode = '22023';
  end if;
  computed_sha := encode(sha256(convert_to(p_raw_report, 'UTF8')), 'hex');
  if p_raw_sha is distinct from computed_sha then
    raise exception 'digest_mismatch' using errcode = '22023';
  end if;
  if octet_length(p_raw_report) > 4952756 then
    raise exception 'report_too_large' using errcode = '22023';
  end if;
  -- Pinned ingress session must still hold the session slot.
  if not exists (
    select 1 from pg_locks l
    where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted and l.objsubid = 1
      and l.classid = ((slot_key >> 32) & 4294967295)::oid
      and l.objid   = (slot_key & 4294967295)::oid
  ) then
    raise exception 'session_slot_lost' using errcode = '42501';
  end if;
  begin
    raw := p_raw_report::jsonb;
  exception when others then
    raise exception 'invalid_report_json' using errcode = '22023';
  end;
  if raw->>'schema_version' is distinct from '4' then
    raise exception 'invalid_schema' using errcode = '22023';
  end if;
  -- Current binding -> website scope under row locks.
  sc := htp_s14_private.guard_lock_scope(p_token);
  -- Serialize the delivery UUID across paths.
  perform pg_advisory_xact_lock(hashtextextended(p_delivery_id::text, 0));
  -- Exact already-committed worker row wins, before any proof/gate work.
  select * into old from public.seosmith_audits a where a.delivery_id = p_delivery_id;
  if found then
    -- Only an exact already-committed worker schema-4 row is idempotent. A
    -- legacy/other-row-kind row with the same UUID, scope and digest must not
    -- be acknowledged as a worker success (review F4).
    if old.website_id <> (sc->>'website_id')::uuid
       or old.generation <> (sc->>'generation')::bigint
       or old.fqdn is distinct from sc->>'fqdn'
       or old.sha256 is distinct from p_raw_sha
       or old.schema_version is distinct from '4'
       or old.ingestion_source is distinct from 'worker' then
      raise exception 'delivery_conflict' using errcode = '23505';
    end if;
    return jsonb_build_object('delivery_id', p_delivery_id, 'sha256', p_raw_sha, 'accepted', true);
  end if;
  -- New row: exact, unexpired, scoped proof only.
  if p_proof_id is null then
    raise exception 'proof_required' using errcode = '42501';
  end if;
  select * into proof from htp_s14_private.pending_proofs pp where pp.proof_id = p_proof_id;
  if not found then
    raise exception 'proof_unavailable' using errcode = '42501';
  end if;
  if proof.expires_at <= clock_timestamp() then
    raise exception 'proof_expired' using errcode = '42501';
  end if;
  if proof.delivery_id <> p_delivery_id
     or proof.website_id <> (sc->>'website_id')::uuid
     or proof.generation <> (sc->>'generation')::bigint
     or proof.fqdn is distinct from sc->>'fqdn'
     or proof.raw_sha256 <> p_raw_sha
     or proof.raw_bytes <> octet_length(p_raw_report) then
    raise exception 'proof_scope_mismatch' using errcode = '42501';
  end if;
  adm := htp_s14_private.guard_lock_admission(proof.validator_revision, proof.url_profile);
  if not (adm->>'new_admission')::boolean then
    raise exception 'new_admission_disabled' using errcode = '42501';
  end if;
  if not (adm->>'approved')::boolean or (adm->>'revoked')::boolean then
    raise exception 'revision_not_allowed' using errcode = '42501';
  end if;
  -- The raw bytes must themselves carry the authenticated identity.
  if raw#>>'{request,request_id}' is distinct from p_delivery_id::text
     or raw#>>'{request,website_id}' is distinct from (sc->>'website_id')
     or raw#>>'{request,binding_generation}' is distinct from (sc->>'generation')
     or split_part(split_part(raw#>>'{request,url}', '://', 2), '/', 1) is distinct from (sc->>'fqdn') then
    raise exception 'invalid_binding_or_report' using errcode = '22023';
  end if;
  -- Atomic consumption + provenance copy.
  delete from htp_s14_private.pending_proofs where proof_id = p_proof_id;
  insert into public.seosmith_audits (
    delivery_id, website_id, fqdn, generation, sha256, report, schema_version,
    raw_report, raw_bytes, validation_revision, validator_build, wire_version,
    url_profile, catalog_version, summary, summary_sha256, ingestion_source)
  values (
    p_delivery_id, (sc->>'website_id')::uuid, sc->>'fqdn', (sc->>'generation')::bigint,
    p_raw_sha, raw, '4', p_raw_report, octet_length(p_raw_report),
    proof.validator_revision, proof.validator_build, proof.wire_version,
    proof.url_profile, proof.catalog_version, proof.summary, proof.summary_sha256, 'worker');
  return jsonb_build_object('delivery_id', p_delivery_id, 'sha256', p_raw_sha, 'accepted', true);
end $$;

-- ---------------------------------------------------------------------------
-- 10. One owned immutable read: extends the existing owner detail/download
--     branch (public.seosmith_audit_detail) for retained schema4. It is not a
--     new endpoint; the signature and JWT owner check mirror the deployed path.
--     Outputs are bound to the same authorized raw report/digest/summary that
--     the commit persisted. Not PostgREST-exposed in this isolated database.
-- ---------------------------------------------------------------------------
create function public.seosmith_audit_detail(p_website_id uuid, p_delivery_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  w record;
  a record;
begin
  select wb.id, wb.fqdn into w
    from public.websites wb
    where wb.id = p_website_id and wb.owner_id = auth.uid();
  if not found or coalesce(auth.jwt()->>'is_anonymous', 'true') <> 'false' then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  select * into a
    from public.seosmith_audits au
    where au.delivery_id = p_delivery_id
      and au.website_id = w.id
      and au.fqdn = w.fqdn
      and au.schema_version = '4';
  if not found then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  return jsonb_build_object(
    'delivery_id', a.delivery_id,
    'website_id', a.website_id,
    'fqdn', a.fqdn,
    'generation', a.generation,
    'sha256', a.sha256,
    'raw_report', a.raw_report,
    'raw_bytes', a.raw_bytes,
    'summary', a.summary,
    'summary_sha256', a.summary_sha256,
    'summary_bytes', octet_length(a.summary),
    'validation_revision', a.validation_revision,
    'validator_build', a.validator_build,
    'wire_version', a.wire_version,
    'url_profile', a.url_profile,
    'catalog_version', a.catalog_version,
    'ingestion_source', a.ingestion_source,
    'received_at', a.received_at,
    'revision_status', jsonb_build_object(
      'approved', coalesce((select rr.approved from htp_s14_private.revisions rr
                            where rr.revision = a.validation_revision and rr.profile = a.url_profile), false),
      'revoked_after_acceptance', coalesce((select rr.revoked from htp_s14_private.revisions rr
                            where rr.revision = a.validation_revision and rr.profile = a.url_profile), false))
  );
end $$;
revoke all on function public.seosmith_audit_detail(uuid, uuid) from public, anon, service_role;
grant execute on function public.seosmith_audit_detail(uuid, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 11. Operator state + bounded expired-only cleanup.
-- ---------------------------------------------------------------------------
create function htp_s14_private.operator_set_gate(p_name text, p_enabled boolean)
returns void language sql security definer set search_path = '' as $$
  update htp_s14_private.gates set enabled = p_enabled where name = p_name
$$;

create function htp_s14_private.operator_set_revision(
  p_revision integer, p_profile text, p_approved boolean, p_revoked boolean)
returns void language sql security definer set search_path = '' as $$
  update htp_s14_private.revisions
    set approved = p_approved, revoked = p_revoked
    where revision = p_revision and profile = p_profile
$$;

create function htp_s14_private.operator_cleanup_expired(p_batch integer default 64)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  n integer;
begin
  if p_batch is null or p_batch < 1 or p_batch > 64 then
    raise exception 'invalid_batch' using errcode = '22023';
  end if;
  with expired as (
    select pp.proof_id
    from htp_s14_private.pending_proofs pp
    where pp.expires_at <= clock_timestamp()
    order by pp.expires_at
    limit p_batch
    for update skip locked
  )
  delete from htp_s14_private.pending_proofs target
    using expired
    where target.proof_id = expired.proof_id;
  get diagnostics n = row_count;
  return n;
end $$;

-- ---------------------------------------------------------------------------
-- 12. SECURITY INVOKER schema4 insert guard on the audit table.
-- ---------------------------------------------------------------------------
create function public.seosmith_audits_schema4_guard()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if new.schema_version = '4' then
    if current_user <> 'htp_s14_commit_owner' then
      raise exception 'schema4_insert_denied' using errcode = '42501';
    end if;
    if new.ingestion_source is distinct from 'worker' then
      raise exception 'schema4_source_denied' using errcode = '42501';
    end if;
    if new.raw_report is null
       or new.sha256 is distinct from encode(sha256(convert_to(new.raw_report, 'UTF8')), 'hex') then
      raise exception 'schema4_digest_mismatch' using errcode = '22023';
    end if;
    if new.report is distinct from new.raw_report::jsonb then
      raise exception 'schema4_raw_parsed_mismatch' using errcode = '22023';
    end if;
    if new.report->>'schema_version' is distinct from '4' then
      raise exception 'schema4_parsed_schema_mismatch' using errcode = '22023';
    end if;
    if new.summary is null
       or new.summary_sha256 is distinct from encode(sha256(convert_to(new.summary, 'UTF8')), 'hex') then
      raise exception 'schema4_summary_mismatch' using errcode = '22023';
    end if;
  end if;
  return new;
end $$;

create trigger seosmith_audits_schema4_guard
  before insert on public.seosmith_audits
  for each row execute function public.seosmith_audits_schema4_guard();

-- Committed schema-4 provenance is append-only for every non-superuser: UPDATE
-- and DELETE are denied, and a legacy row can never be promoted into schema 4.
-- Legacy (schema_version <> '4') rows keep their existing production UPDATE/
-- DELETE semantics. A migration owner who disables the trigger remains the
-- same explicitly trusted operator as the insert guard (review A/B F3).
create function public.seosmith_audits_schema4_immutable()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    if old.schema_version = '4' then
      raise exception 'schema4_row_immutable' using errcode = '42501';
    end if;
    return old;
  end if;
  if old.schema_version = '4' or new.schema_version = '4' then
    raise exception 'schema4_row_immutable' using errcode = '42501';
  end if;
  return new;
end $$;

create trigger seosmith_audits_schema4_immutable
  before update or delete on public.seosmith_audits
  for each row execute function public.seosmith_audits_schema4_immutable();

-- ---------------------------------------------------------------------------
-- 13. Function ownership: every routine is owned by a NOLOGIN role; no API
--     principal owns a function. The commit owner can execute the guard helper.
-- ---------------------------------------------------------------------------
alter function htp_s14_private.guard_lock_scope(text)                                owner to htp_s14_guard_owner;
alter function htp_s14_private.guard_lock_admission(integer, text)                   owner to htp_s14_guard_owner;
alter function htp_s14_private.acquire_worker_slot_preflight(text, uuid)             owner to htp_s14_guard_owner;
alter function htp_s14_private.release_worker_slot()                                 owner to htp_s14_guard_owner;
alter function htp_s14_private.persist_proof_v1(jsonb, text)                        owner to htp_s14_proof_owner;
alter function htp_s14_private.commit_worker_v1(text, uuid, text, text, uuid)        owner to htp_s14_commit_owner;
alter function public.seosmith_audit_detail(uuid, uuid)                              owner to htp_s14_operator;
alter function htp_s14_private.operator_set_gate(text, boolean)                      owner to htp_s14_operator;
alter function htp_s14_private.operator_set_revision(integer, text, boolean, boolean) owner to htp_s14_operator;
alter function htp_s14_private.operator_cleanup_expired(integer)                     owner to htp_s14_operator;

-- ---------------------------------------------------------------------------
-- 14. Lock down function execution and grant only the agreed operations.
-- ---------------------------------------------------------------------------
revoke all on all functions in schema htp_s14_private from public;
revoke all on schema htp_s14_private from public, anon, authenticated, service_role;
revoke all on public.websites, public.seosmith_bindings, public.seosmith_audits from public, anon, authenticated;
grant all on public.websites, public.seosmith_bindings, public.seosmith_audits to service_role;
-- The ALL grant includes TRUNCATE. Revoke it so the append-only UPDATE/DELETE
-- trigger cannot be bypassed by truncating the retained provenance table
-- (review Pi). This is a local prototype privilege, not a hosted migration.
revoke truncate on public.websites, public.seosmith_bindings, public.seosmith_audits from service_role;

grant execute on function htp_s14_private.acquire_worker_slot_preflight(text, uuid) to htp_s14_ingress;
grant execute on function htp_s14_private.commit_worker_v1(text, uuid, text, text, uuid)  to htp_s14_ingress;
grant execute on function htp_s14_private.release_worker_slot()                          to htp_s14_ingress;
grant execute on function htp_s14_private.persist_proof_v1(jsonb, text)                 to htp_s14_proof_writer;
-- The read extension is the existing public owner detail path, not a private grant.
revoke all on function public.seosmith_audit_detail(uuid, uuid) from public, anon, service_role;
grant execute on function public.seosmith_audit_detail(uuid, uuid)                   to authenticated;
-- Cross-grant: the commit definer may call the guard helper only.
grant execute on function htp_s14_private.guard_lock_scope(text)                         to htp_s14_commit_owner;
grant execute on function htp_s14_private.guard_lock_admission(integer, text)            to htp_s14_commit_owner;

commit;
