-- DISPOSABLE TEST BRIDGE ONLY. Never install as a production receiver/migration.
-- Node validates before writing exact raw-byte attestations using the local admin.
-- API/PostgREST callers have no insertion/execute privilege on this private schema.
create schema s14_disposable;
revoke all on schema s14_disposable from public,anon,authenticated;
create table s14_disposable.validated (
 sha text primary key, raw text not null, report jsonb not null, summary jsonb not null
);
revoke all on s14_disposable.validated from public,anon,authenticated;
do $$begin
 execute replace(pg_get_functiondef('public.seosmith_summary(jsonb)'::regprocedure),'FUNCTION public.seosmith_summary(', 'FUNCTION public.s14_baseline_summary(');
 execute replace(pg_get_functiondef('public.seosmith_check_raw_report(text)'::regprocedure),'FUNCTION public.seosmith_check_raw_report(', 'FUNCTION public.s14_baseline_raw(');
 execute replace(pg_get_functiondef('public.seosmith_audit_detail(uuid,uuid)'::regprocedure),'FUNCTION public.seosmith_audit_detail(', 'FUNCTION public.s14_baseline_detail(');
end$$;
revoke all on function public.s14_baseline_summary(jsonb),public.s14_baseline_raw(text),public.s14_baseline_detail(uuid,uuid) from public,anon,authenticated;
create or replace function public.seosmith_check_raw_report(raw text) returns void
language plpgsql stable security definer set search_path='' as $$begin
 if ($1::jsonb)->'schema_version'='4'::jsonb then
  if octet_length($1)>4952756 or not exists(select 1 from s14_disposable.validated v where v.sha=encode(sha256(convert_to($1,'UTF8')),'hex') and v.raw=$1) then
   raise exception 's14_unvalidated_raw' using errcode='22023';
  end if;
 else perform public.s14_baseline_raw($1); end if;
end$$;
create or replace function public.seosmith_summary(r jsonb) returns jsonb
language plpgsql stable security definer set search_path='' as $$declare result jsonb;begin
 if r->'schema_version'='4'::jsonb then
  select summary into result from s14_disposable.validated where report=r limit 1;
  if result is null then raise exception 's14_unvalidated_report' using errcode='22023';end if;
  return result;
 end if;
 return public.s14_baseline_summary(r);
end$$;
create or replace function public.seosmith_audit_detail(p_website_id uuid,p_delivery_id uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$declare result jsonb;begin
 -- Baseline function performs the actual owner and current-host checks first.
 result:=public.s14_baseline_detail(p_website_id,p_delivery_id);
 if result#>'{report,schema_version}'='4'::jsonb then
  return result||jsonb_build_object('summary',public.seosmith_summary(result->'report'));
 end if;
 return result;
end$$;
-- Capabilities intentionally remain schema1/2. All changes die with the container.
