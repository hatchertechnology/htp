-- Local assertion helpers for the disposable S14 native receipts experiment.
-- SECURITY INVOKER (default): dynamic SQL in expect_* runs with the caller's
-- privileges, so role separation is exercised, not bypassed.
create schema if not exists tests;

create or replace function tests.assert(p_ok boolean, p_label text)
returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'ASSERT FAILED: %', p_label;
  end if;
end $$;

create or replace function tests.assert_eq(p_actual text, p_expected text, p_label text)
returns void language plpgsql as $$
begin
  if p_actual is distinct from p_expected then
    raise exception 'ASSERT FAILED: % expected=[%] actual=[%]', p_label, p_expected, p_actual;
  end if;
end $$;

create or replace function tests.expect_state(p_label text, p_sql text, p_state text)
returns void language plpgsql as $$
declare
  s text;
begin
  begin
    execute p_sql;
  exception when others then
    get stacked diagnostics s = returned_sqlstate;
    if s = p_state then
      return;
    end if;
    raise exception 'ASSERT FAILED %: got state % not %: %', p_label, s, p_state, sqlerrm;
  end;
  raise exception 'ASSERT FAILED %: statement unexpectedly succeeded', p_label;
end $$;

create or replace function tests.expect_ok(p_label text, p_sql text)
returns void language plpgsql as $$
begin
  execute p_sql;
exception when others then
  raise exception 'ASSERT FAILED %: unexpected state %: %', p_label, sqlstate, sqlerrm;
end $$;

create or replace function tests.proof_context(
  p_delivery uuid, p_website uuid, p_generation bigint, p_fqdn text,
  p_raw_sha text, p_raw_bytes bigint, p_summary_sha text,
  p_revision integer default 4, p_profile text default 's14-url-1',
  p_build text default 's14-receiver-0.2.0')
returns jsonb language sql immutable as $$
  select jsonb_build_object(
    'delivery_id', p_delivery, 'website_id', p_website, 'generation', p_generation,
    'fqdn', p_fqdn, 'raw_sha256', p_raw_sha, 'raw_bytes', p_raw_bytes,
    'wire_version', 's14-wire-1', 'catalog_version', 's14-1', 'url_profile', p_profile,
    'validator_revision', p_revision, 'validator_build', p_build,
    'summary_sha256', p_summary_sha)
$$;

create or replace function tests.audit_insert_sql(
  p_delivery uuid, p_website uuid, p_sha text, p_report text, p_schema text,
  p_raw text, p_bytes integer, p_build text, p_profile text, p_summary text,
  p_summary_sha text, p_source text)
returns text language sql immutable as $$
  select format(
    'insert into public.seosmith_audits (delivery_id,website_id,fqdn,generation,sha256,report,schema_version,raw_report,raw_bytes,validation_revision,validator_build,wire_version,url_profile,catalog_version,summary,summary_sha256,ingestion_source) values (%L::uuid,%L::uuid,%L,1,%L,%L::jsonb,%L,%L,%s,4,%L,%L,%L,%L,%L,%L,%L)',
    p_delivery, p_website, 'example.com', p_sha, p_report, p_schema, p_raw, p_bytes,
    p_build, 's14-wire-1', p_profile, 's14-1', p_summary, p_summary_sha, p_source)
$$;

grant usage on schema tests
  to htp_s14_ingress, htp_s14_proof_writer, htp_s14_commit_owner, htp_s14_proof_owner,
     htp_s14_guard_owner, htp_s14_operator, authenticated, anon, service_role;
grant execute on all functions in schema tests
  to htp_s14_ingress, htp_s14_proof_writer, htp_s14_commit_owner, htp_s14_proof_owner,
     htp_s14_guard_owner, htp_s14_operator, authenticated, anon, service_role;
