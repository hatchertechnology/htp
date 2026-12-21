-- Platform baseline for stock PostgreSQL 17.
--
-- The migrations in ../migrations were written against Supabase's Postgres
-- image, which supplies three request roles, an `auth` schema and default
-- grants. This file supplies the same on a plain server, so the migrations
-- apply unchanged, and replaces Supabase Auth with a mapping from an external
-- identity provider (issuer + subject) to HTP's own user id.
--
-- Applied once, before any migration, by scripts/platform/migrate.sh.
-- Safe to run again.

do $$
begin
  if not exists (select from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
  -- PostgREST connects as this role and switches to one of the three above.
  -- It has no password here; the deployment sets one.
  if not exists (select from pg_roles where rolname = 'authenticator') then create role authenticator login noinherit; end if;
end $$;
grant anon, authenticated, service_role to authenticator;

grant usage on schema public to anon, authenticated, service_role;
-- Supabase's defaults. Migrations revoke what each table and function must not expose.
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;

create schema if not exists auth;
grant usage on schema auth to anon, authenticated, service_role;

-- One row per person. `id` is the owner id used throughout `public`.
-- (issuer, subject) is the identity provider's name for that person. Rows are
-- written only by the API, at first sign-in, with the service role.
create table if not exists auth.users (
  id uuid primary key default gen_random_uuid(),
  issuer text not null check (issuer ~ '^https://[^[:space:]]{1,200}$' or issuer = 'htp-fixture'),
  subject text not null check (length(subject) between 1 and 200),
  email text check (email is null or length(email) <= 320),
  created_at timestamptz not null default now(),
  unique (issuer, subject)
);
revoke all on auth.users from public, anon, authenticated;
grant select, insert, update on auth.users to service_role;

-- The verified token claims exactly as PostgREST received them.
create or replace function auth.raw_claims() returns jsonb language sql stable
set search_path = '' as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
$$;

-- HTP's user id for the caller, or null.
-- A token signed by HTP's own key (issuer `htp`) carries `htp_role`; its
-- subject, when it is a uuid, is used directly. Any other token is looked up by
-- issuer and subject.
create or replace function auth.uid() returns uuid language sql stable security definer
set search_path = '' as $$
  select case
    when c->>'iss' = 'htp' then
      case when c->>'sub' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (c->>'sub')::uuid end
    else (select u.id from auth.users u where u.issuer = c->>'iss' and u.subject = c->>'sub')
  end
  from (select auth.raw_claims() as c) claims
$$;

-- The claims as the migrations expect them: `sub` is HTP's user id, and
-- `is_anonymous` is always false because anonymous sign-in no longer exists.
create or replace function auth.jwt() returns jsonb language sql stable
set search_path = '' as $$
  select auth.raw_claims() || jsonb_build_object('sub', auth.uid(), 'is_anonymous', false)
$$;

-- PostgREST runs this before every request (db-pre-request).
--
-- PostgREST accepts a role from the `htp_role` claim of any token whose
-- signature it can verify, and its key set holds the identity provider's keys
-- as well as HTP's. So a role is honoured only from HTP's own issuer; the
-- identity provider must never be able to name a database role.
--
-- A token without `htp_role` arrives as `anon`; a caller with an HTP account
-- becomes `authenticated` for the rest of the transaction. Must stay security
-- invoker: SET ROLE is not allowed inside a security definer function.
create or replace function auth.pre_request() returns void language plpgsql
set search_path = '' as $$
declare c jsonb := auth.raw_claims();
begin
  if c ? 'htp_role' and c->>'iss' is distinct from 'htp' then
    raise insufficient_privilege using message = 'role claim from an untrusted issuer';
  end if;
  if current_user = 'anon' and not (c ? 'htp_role') and auth.uid() is not null then
    set local role authenticated;
  end if;
end $$;

-- Returns HTP's user id for an identity, creating the account on first use.
-- Called by the API with the service role when a person signs in. PostgREST
-- runs reads in read-only transactions, so this cannot happen in pre_request.
create or replace function public.ensure_user(p_issuer text, p_subject text, p_email text default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare found uuid;
begin
  insert into auth.users (issuer, subject, email) values (p_issuer, p_subject, p_email)
  on conflict (issuer, subject) do update set email = coalesce(excluded.email, auth.users.email)
  returning id into found;
  return found;
end $$;
revoke all on function public.ensure_user(text, text, text) from public, anon, authenticated;
grant execute on function public.ensure_user(text, text, text) to service_role;

revoke all on function auth.raw_claims(), auth.uid(), auth.jwt(), auth.pre_request() from public;
grant execute on function auth.raw_claims(), auth.uid(), auth.jwt() to anon, authenticated, service_role;
grant execute on function auth.pre_request() to anon, authenticated, service_role;

-- Migration ledger for scripts/platform/migrate.sh.
create schema if not exists platform;
create table if not exists platform.migrations (
  version text primary key,
  applied_at timestamptz not null default now()
);
revoke all on schema platform from public;

-- Signing keys the data API trusts.
-- HTP's own public keys live in platform.signing_keys and are managed by an
-- administrator. The identity provider's keys change when it rotates them, so
-- the scheduler passes the provider's current set to
-- public.platform_set_identity_keys with the service token. That function
-- always keeps HTP's own keys, so a bad or empty provider set cannot lock the
-- service out of the database.
create table if not exists platform.signing_keys (
  kid text primary key check (kid <> ''),
  jwk jsonb not null check (jwk->>'kty' = 'RSA' and not jwk ? 'd' and jwk->>'kid' = kid)
);

create or replace function public.platform_set_identity_keys(p_keys jsonb)
returns integer language plpgsql security definer set search_path = '' as $$
declare own jsonb; provider jsonb; merged jsonb;
begin
  if jsonb_typeof(p_keys) is distinct from 'array' or jsonb_array_length(p_keys) > 16 then
    raise exception 'identity_keys_invalid' using errcode = '22023';
  end if;
  if exists (
    select from jsonb_array_elements(p_keys) k
    where jsonb_typeof(k) <> 'object' or k->>'kty' is distinct from 'RSA' or k ? 'd'
      or coalesce(k->>'kid', '') = '' or coalesce(k->>'n', '') = '' or coalesce(k->>'e', '') = ''
      or exists (select from platform.signing_keys s where s.kid = k->>'kid')
  ) then
    raise exception 'identity_keys_invalid' using errcode = '22023';
  end if;
  select coalesce(jsonb_agg(jwk order by kid), '[]'::jsonb) into own from platform.signing_keys;
  if jsonb_array_length(own) = 0 then raise exception 'own_signing_key_missing' using errcode = '55000'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('kty', k->'kty', 'kid', k->'kid', 'n', k->'n', 'e', k->'e',
    'alg', coalesce(k->'alg', '"RS256"'::jsonb), 'use', '"sig"'::jsonb) order by k->>'kid'), '[]'::jsonb)
    into provider from jsonb_array_elements(p_keys) k;
  merged := jsonb_build_object('keys', own || provider);
  if merged::text is distinct from (
    select substr(c, length('pgrst.jwt_secret=') + 1) from pg_catalog.pg_roles r, unnest(r.rolconfig) c
    where r.rolname = 'authenticator' and c like 'pgrst.jwt_secret=%'
  ) then
    execute format('alter role authenticator set pgrst.jwt_secret = %L', merged::text);
    notify pgrst, 'reload config';
  end if;
  return jsonb_array_length(provider);
end $$;
revoke all on function public.platform_set_identity_keys(jsonb) from public, anon, authenticated;
grant execute on function public.platform_set_identity_keys(jsonb) to service_role;
