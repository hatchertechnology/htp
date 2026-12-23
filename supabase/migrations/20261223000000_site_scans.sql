-- Site scans: one queue of website scans, filled by owners ("Scan now") and by a
-- 48-hour rule, and worked by one scanner that asks for the next scan.
-- One transaction: migrate.sh runs psql in autocommit, so without it a failure
-- would leave half of this behind.
-- Lock order, wherever a function takes more than one of these:
--   1. the queue lock, an advisory lock on 'site_scans' (request_site_scan and
--      claim_site_scan, before anything else);
--   2. the worker row;
--   3. the delivery lock, an advisory lock on the delivery id
--      (commit_seosmith_audit_v4, after the worker row);
--   4. the website row;
--   5. the scan row.
-- No function takes both advisory locks.
begin;
set local lock_timeout = '5s';

create table public.seosmith_workers (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  token_sha256 text not null unique check (token_sha256 ~ '^[a-f0-9]{64}$'),
  enabled boolean not null default true,
  last_seen_at timestamptz
);

-- A scan's id is also the scanner's request id and the report's delivery id.
-- A renamed site is a new site, so history is read by website and fqdn.
create table public.site_scans (
  id uuid primary key default gen_random_uuid(),
  website_id uuid not null references public.websites(id) on delete cascade,
  fqdn text not null,
  reason text not null check (reason in ('requested','scheduled')),
  requested_by uuid references auth.users(id) on delete set null,
  state text not null default 'waiting' check (state in ('waiting','running','done','failed')),
  limits jsonb not null,
  requested_at timestamptz not null default now(),
  started_at timestamptz,
  last_report_at timestamptz,
  finished_at timestamptz,
  attempts integer not null default 0,
  error text,
  check (state not in ('done','failed') or finished_at is not null)
);
create unique index site_scans_one_active_per_site on public.site_scans(website_id) where state in ('waiting','running');
create unique index site_scans_one_running on public.site_scans(state) where state = 'running';
create index site_scans_history on public.site_scans(website_id, fqdn, finished_at desc);

alter table public.seosmith_workers enable row level security;
alter table public.site_scans enable row level security;
revoke all on public.seosmith_workers, public.site_scans from public, anon, authenticated, service_role;
grant select, insert, update on public.seosmith_workers to service_role;
grant select on public.site_scans to service_role;

-- The address's last ended scan, if it has one.
create function public.site_scan_last(p_website_id uuid, p_fqdn text)
returns setof public.site_scans language sql stable security definer set search_path = ''
as $$
  select * from public.site_scans s
   where s.website_id = p_website_id and s.fqdn = p_fqdn and s.state in ('done','failed')
   order by s.finished_at desc, s.id limit 1
$$;

-- The failures that mean the site was too big for one report. The last one: HTP
-- was reached, but took too long over the report each time.
create function public.site_scan_size_codes()
returns text[] language sql immutable security definer set search_path = ''
as $$
  select array['report_byte_limit','policy_manifest_limit','evidence_extension_limit','policy_extension_limit','htp_report_limit',
    'report_upload_timeout']
$$;

-- The limits for a new scan: the defaults, lowered to what the address's last
-- ended scan used, and to half of that when it was too big for one report.
-- Lowering a default here reaches every site at its next scan. Raising one does
-- not: a site already scanned keeps the limits of its last scan.
create function public.site_scan_limits(p_website_id uuid, p_fqdn text)
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
declare
  v_limits jsonb := '{"max_pages":300,"max_resources":1000,"max_duration_seconds":3600,"delay_ms":1000,"check_external_links":false}';
  v_last public.site_scans;
  v_pages integer;
  v_resources integer;
begin
  select * into v_last from public.site_scan_last(p_website_id, p_fqdn);
  if not found then return v_limits; end if;
  v_pages := (v_last.limits->>'max_pages')::integer;
  v_resources := (v_last.limits->>'max_resources')::integer;
  if v_last.state = 'failed' and v_last.error = any(public.site_scan_size_codes()) then
    v_pages := greatest(v_pages / 2, 50);
    v_resources := greatest(v_resources / 2, 100);
  end if;
  return v_limits || jsonb_build_object(
    'max_pages', least((v_limits->>'max_pages')::integer, v_pages),
    'max_resources', least((v_limits->>'max_resources')::integer, v_resources));
end $$;

-- When the address is next due: 48 hours after its last scan ended, 6 after a
-- failed one, and always for an address that was never scanned.
create function public.site_scan_due_at(p_website_id uuid, p_fqdn text)
returns timestamptz language sql stable security definer set search_path = ''
as $$
  select coalesce((
    select s.finished_at + case s.state when 'done' then interval '48 hours' else interval '6 hours' end
      from public.site_scan_last(p_website_id, p_fqdn) s
  ), '-infinity')
$$;

-- What the owner sees. The caller has already checked access.
create function public.site_scan_view(p_website_id uuid, p_fqdn text)
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
declare
  v_active public.site_scans;
  v_last public.site_scans;
  v_active_json jsonb;
  v_last_json jsonb;
  v_next timestamptz;
  v_can_request timestamptz;
begin
  select * into v_active from public.site_scans s
    where s.website_id = p_website_id and s.fqdn = p_fqdn and s.state in ('waiting','running');
  if found then
    v_active_json := jsonb_build_object(
      'id', v_active.id,
      'state', case when v_active.state = 'waiting' then 'waiting'
                    when v_active.last_report_at < now() - interval '5 minutes' then 'paused'
                    else 'scanning' end,
      'reason', v_active.reason,
      'requested_at', v_active.requested_at,
      'started_at', v_active.started_at,
      -- Older waiting scans and the running one, across all sites.
      'ahead', case when v_active.state = 'running' then 0 else (
        select count(*) from public.site_scans s
         where s.state = 'running'
            or (s.state = 'waiting' and (s.requested_at, s.id) < (v_active.requested_at, v_active.id))) end);
  else
    v_next := nullif(public.site_scan_due_at(p_website_id, p_fqdn), '-infinity');
  end if;

  select * into v_last from public.site_scan_last(p_website_id, p_fqdn);
  if found then
    v_last_json := jsonb_build_object(
      'id', v_last.id, 'state', v_last.state, 'finished_at', v_last.finished_at, 'error', v_last.error,
      'report_saved', exists (select 1 from public.seosmith_audits a where a.delivery_id = v_last.id));
  end if;

  select max(s.finished_at) + interval '1 hour' into v_can_request from public.site_scans s
    where s.website_id = p_website_id and s.fqdn = p_fqdn and s.state = 'done';

  return jsonb_build_object(
    'active', v_active_json,
    'last', v_last_json,
    'next_automatic_at', v_next,
    'can_request_at', case when v_can_request > now() then v_can_request end,
    'scanner_offline', not exists (
      select 1 from public.seosmith_workers w where w.enabled and w.last_seen_at > now() - interval '10 minutes'));
end $$;

-- Identifies the scanner by its credential and records that it was seen.
-- Returns whether it is enabled.
create function public.site_scan_worker(p_token text)
returns boolean language plpgsql volatile security definer set search_path = ''
as $$
declare v_enabled boolean;
begin
  update public.seosmith_workers set last_seen_at = now()
   where token_sha256 = encode(sha256(convert_to(p_token, 'UTF8')), 'hex')
  returning enabled into v_enabled;
  if not found then raise exception 'invalid_worker' using errcode = '42501'; end if;
  return v_enabled;
end $$;

revoke all on function public.site_scan_last(uuid, text) from public, anon, authenticated, service_role;
revoke all on function public.site_scan_size_codes() from public, anon, authenticated, service_role;
revoke all on function public.site_scan_limits(uuid, text) from public, anon, authenticated, service_role;
revoke all on function public.site_scan_due_at(uuid, text) from public, anon, authenticated, service_role;
revoke all on function public.site_scan_view(uuid, text) from public, anon, authenticated, service_role;
revoke all on function public.site_scan_worker(text) from public, anon, authenticated, service_role;

create function public.request_site_scan(p_website_id uuid)
returns jsonb language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_fqdn text;
  v_status jsonb;
  v_outcome text;
begin
  perform pg_advisory_xact_lock(hashtextextended('site_scans', 0));
  select w.fqdn into v_fqdn from public.websites w
    where w.id = p_website_id and w.owner_id = (select auth.uid())
      and (select auth.jwt()->>'is_anonymous') = 'false'
    for share;
  if not found then return null; end if;

  v_status := public.site_scan_view(p_website_id, v_fqdn);
  if v_status->>'active' is not null then
    v_outcome := 'active';
  elsif v_status->>'can_request_at' is not null then
    v_outcome := 'too_soon';
  else
    insert into public.site_scans(website_id, fqdn, reason, requested_by, limits)
    values (p_website_id, v_fqdn, 'requested', (select auth.uid()), public.site_scan_limits(p_website_id, v_fqdn));
    v_outcome := 'created';
    v_status := public.site_scan_view(p_website_id, v_fqdn);
  end if;
  return jsonb_build_object(
    'outcome', v_outcome,
    'available_at', case when v_outcome = 'too_soon' then v_status->'can_request_at' end,
    'scan', v_status);
end $$;

create function public.site_scan_status(p_website_id uuid)
returns jsonb language sql stable security definer set search_path = ''
as $$
  select public.site_scan_view(w.id, w.fqdn) from public.websites w
   where w.id = p_website_id and w.owner_id = (select auth.uid())
     and (select auth.jwt()->>'is_anonymous') = 'false'
$$;

-- The next scan for the scanner, as its CrawlRequest, or null when there is
-- nothing to do: a stalled scan, then the oldest request, then the most overdue
-- site.
create function public.claim_site_scan(p_token text)
returns jsonb language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_scan public.site_scans;
  v_id uuid;
  v_website uuid;
  v_fqdn text;
begin
  perform pg_advisory_xact_lock(hashtextextended('site_scans', 0));
  if not public.site_scan_worker(p_token) then return null; end if;

  select s.website_id into v_website from public.site_scans s where s.state = 'running';
  if found then
    perform 1 from public.websites w where w.id = v_website for share;
    select * into v_scan from public.site_scans s where s.state = 'running' for update;
    if found then
      if v_scan.last_report_at > now() - interval '5 minutes' then return null; end if;
      if v_scan.attempts >= 4 then
        update public.site_scans set state = 'failed', finished_at = now(), error = 'too_many_attempts' where id = v_scan.id;
        v_scan := null;
      else
        update public.site_scans set attempts = attempts + 1, last_report_at = now() where id = v_scan.id returning * into v_scan;
      end if;
    end if;
  end if;

  -- A rename or delete can take the chosen request away while its website is
  -- being locked; then the next one is chosen.
  while v_scan.id is null loop
    select s.id, s.website_id into v_id, v_website from public.site_scans s
      where s.state = 'waiting' order by s.requested_at, s.id limit 1;
    exit when not found;
    perform 1 from public.websites w where w.id = v_website for share;
    update public.site_scans set state = 'running', started_at = now(), last_report_at = now(), attempts = 1
      where id = v_id and state = 'waiting' returning * into v_scan;
  end loop;

  -- No scan is active here, so every due site is free to be scanned.
  if v_scan.id is null then
    select w.id into v_website from public.websites w
      cross join lateral (select public.site_scan_due_at(w.id, w.fqdn) as at) due
      where due.at < now()
      order by due.at, w.fqdn, w.id limit 1;
    if not found then return null; end if;
    select w.fqdn into v_fqdn from public.websites w where w.id = v_website for share;
    if not found then return null; end if;
    insert into public.site_scans(website_id, fqdn, reason, state, limits, started_at, last_report_at, attempts)
    values (v_website, v_fqdn, 'scheduled', 'running', public.site_scan_limits(v_website, v_fqdn), now(), now(), 1)
    returning * into v_scan;
  end if;

  return v_scan.limits || jsonb_build_object(
    'request_id', v_scan.id,
    'website_id', v_scan.website_id,
    'binding_generation', 1,
    'url', 'https://' || v_scan.fqdn || '/');
end $$;

-- "Still working." False tells the scanner to stop.
create function public.report_site_scan(p_token text, p_id uuid)
returns jsonb language plpgsql volatile security definer set search_path = ''
as $$
begin
  if not public.site_scan_worker(p_token) then
    update public.site_scans set state = 'failed', finished_at = now(), error = 'stopped_by_operator'
      where id = p_id and state = 'running';
    return jsonb_build_object('continue', false);
  end if;
  update public.site_scans set last_report_at = now() where id = p_id and state = 'running';
  return jsonb_build_object('continue', found);
end $$;

-- The scanner gave up. Only its own fixed codes are stored.
create function public.fail_site_scan(p_token text, p_id uuid, p_code text)
returns jsonb language plpgsql volatile security definer set search_path = ''
as $$
begin
  perform public.site_scan_worker(p_token);
  update public.site_scans set state = 'failed', finished_at = now(),
    error = case when p_code = any(public.site_scan_size_codes()) or p_code in (
        'crawl_internal_error','population_mismatch','generation_invariant','store_error','adapter_deadline_exceeded',
        'htp_delivery_conflict','htp_semantic_mismatch','htp_delivery_expired','too_many_attempts','report_unavailable',
        'invalid_scan_request','stopped_by_operator')
      then p_code else 'scan_error' end
    where id = p_id and state = 'running';
  return jsonb_build_object('ok', true);
end $$;

revoke all on function public.request_site_scan(uuid) from public, anon, authenticated, service_role;
revoke all on function public.site_scan_status(uuid) from public, anon, authenticated, service_role;
revoke all on function public.claim_site_scan(text) from public, anon, authenticated, service_role;
revoke all on function public.report_site_scan(text, uuid) from public, anon, authenticated, service_role;
revoke all on function public.fail_site_scan(text, uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.request_site_scan(uuid) to authenticated;
grant execute on function public.site_scan_status(uuid) to authenticated;
grant execute on function public.claim_site_scan(text) to service_role;
grant execute on function public.report_site_scan(text, uuid) to service_role;
grant execute on function public.fail_site_scan(text, uuid, text) to service_role;

-- A renamed website is a new site: the scan of the old address ends here.
create function public.fail_scans_on_website_rename() returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if new.fqdn is distinct from old.fqdn then
    update public.site_scans set state = 'failed', finished_at = now(), error = 'site_changed'
      where website_id = new.id and state in ('waiting','running');
  end if;
  return new;
end $$;
revoke all on function public.fail_scans_on_website_rename() from public, anon, authenticated, service_role;
create trigger fail_scans_on_website_rename after update of fqdn on public.websites
  for each row execute function public.fail_scans_on_website_rename();

-- Saving a report: the credential names a worker and the delivery id names a
-- scan. Replaces the 20261211000000 body, where the credential named the website.
-- Errors (message / SQLSTATE):
--   report_limit, invalid_delivery, scan_mismatch  22023
--   invalid_worker 42501; delivery_conflict 23505
--   scan_not_active, validator_disabled 55000
--   invalid_s14_binding, invalid_s14_summary, evidence_invalid 22023 (from the insert trigger)
-- A delivery that is already saved (same report and summary digests) returns its
-- receipt before any current-state check, so a lost response is never stranded.
create or replace function public.commit_seosmith_audit_v4(p_token text,p_delivery_id uuid,p_sha256 text,p_report_json text,p_summary_text text,p_validator_revision text)
returns jsonb language plpgsql security definer set search_path='' set statement_timeout='20s' as $$
declare
  v_enabled boolean;
  v_scan public.site_scans;
  v_old public.seosmith_audits;
  r jsonb;
  v_unreachable boolean;
begin
  if p_report_json is not null and octet_length(p_report_json)>4952756 then raise exception 'report_limit' using errcode='22023'; end if;
  if p_token is null or p_delivery_id is null or p_report_json is null or p_summary_text is null or p_validator_revision is null
     or length(p_token)<32 or p_sha256 is distinct from encode(sha256(convert_to(p_report_json,'UTF8')),'hex') then
    raise exception 'invalid_delivery' using errcode='22023';
  end if;
  select enabled into v_enabled from public.seosmith_workers where token_sha256=encode(sha256(convert_to(p_token,'UTF8')),'hex') for share;
  if not found then raise exception 'invalid_worker' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_delivery_id::text,0));
  select * into v_old from public.seosmith_audits where delivery_id=p_delivery_id;
  if found then
    if v_old.sha256<>p_sha256 or v_old.summary_sha256 is distinct from encode(sha256(convert_to(p_summary_text,'UTF8')),'hex') then
      raise exception 'delivery_conflict' using errcode='23505';
    end if;
  else
    if not v_enabled then raise exception 'invalid_worker' using errcode='42501'; end if;
    -- The website before the scan: a rename holds the website while it ends the scan.
    perform 1 from public.websites w where w.id=(select s.website_id from public.site_scans s where s.id=p_delivery_id) for share;
    select * into v_scan from public.site_scans s where s.id=p_delivery_id for update;
    if not found or v_scan.state<>'running' then raise exception 'scan_not_active' using errcode='55000'; end if;
    begin r := p_report_json::jsonb;
    exception when data_exception then raise exception 'scan_mismatch' using errcode='22023'; end;
    if r->'schema_version' is distinct from '4'::jsonb or
       r#>>'{request,request_id}' is distinct from p_delivery_id::text or
       r#>>'{request,website_id}' is distinct from v_scan.website_id::text or
       r#>>'{request,binding_generation}' is distinct from '1' or
       split_part(split_part(r#>>'{request,url}','://',2),'/',1) is distinct from v_scan.fqdn or
       coalesce(r->>'outcome','') not in ('completed','partial','cancelled','failed') or
       jsonb_typeof(r->'pages') is distinct from 'array' or jsonb_typeof(r->'findings') is distinct from 'array' then
      raise exception 'scan_mismatch' using errcode='22023';
    end if;
    perform 1 from public.seosmith_s14_validators v where v.revision=p_validator_revision and v.enabled for share;
    if not found then
      raise exception 'validator_disabled' using errcode='55000';
    end if;
    insert into public.seosmith_audits(delivery_id,website_id,fqdn,generation,sha256,report,raw_report_json,ingestion_source,summary_text,summary_sha256,validator_revision)
      values(p_delivery_id,v_scan.website_id,v_scan.fqdn,1,p_sha256,r,p_report_json,'worker',p_summary_text,
        encode(sha256(convert_to(p_summary_text,'UTF8')),'hex'),p_validator_revision);
    -- A saved report that shows the site could not be read is a failed scan.
    v_unreachable := r->>'outcome'='failed' or not exists(
      select 1 from jsonb_array_elements(r->'pages') page
       where page->>'is_resource' is distinct from 'true' and page->>'status' ~ '^2[0-9]{2}$');
    update public.site_scans set state=case when v_unreachable then 'failed' else 'done' end,
      error=case when v_unreachable then 'site_unreachable' end, finished_at=now()
     where id=v_scan.id;
  end if;
  return jsonb_build_object('delivery_id',p_delivery_id,'sha256',p_sha256,'accepted',true);
end $$;
revoke all on function public.commit_seosmith_audit_v4(text,uuid,text,text,text,text) from public,anon,authenticated,service_role;
grant execute on function public.commit_seosmith_audit_v4(text,uuid,text,text,text,text) to service_role;

commit;
