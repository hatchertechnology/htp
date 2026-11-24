-- Cooperative S14 end-to-end native receipt integration fixture.
--
-- This is the genuine pairing the synthetic prototype could not show: the raw
-- bytes are the retained schema-4 report and the summary is the canonical v5
-- the pinned receiver derives from that same report. SQL treats the summary as
-- opaque bounded bytes; it verifies exact retained/downloaded bytes, the exact
-- receipt, and an idempotent committed reread after the success
-- acknowledgement is deliberately lost.
--
-- This file does not re-derive any receiver rule and does not modify the
-- scripts/s14-native-receipts prototype; it reuses its schema/seed/helpers.

select :'raw' as raw_text, :'raw_sha' as raw_sha,
       :'summary' as summary_text, :'summary_sha' as summary_sha
\gset

-- 1. The retained report itself carries the authenticated scope identity.
select tests.assert_eq(:'raw_text'::jsonb#>>'{request,request_id}', :'delivery_id',
  'genuine request_id is the delivery id');
select tests.assert_eq(:'raw_text'::jsonb#>>'{request,website_id}', :'website_id',
  'genuine website_id');
select tests.assert_eq(:'raw_text'::jsonb#>>'{request,binding_generation}', '1',
  'genuine binding generation');
select tests.assert_eq(
  split_part(split_part(:'raw_text'::jsonb#>>'{request,url}', '://', 2), '/', 1),
  'example.com', 'genuine fqdn');
select tests.assert_eq(:'raw_text'::jsonb->>'schema_version', '4', 'genuine schema 4');
select tests.assert_eq(:'raw_text'::jsonb->>'engine_version', '0.2.0',
  'genuine engine version');

-- 2. The summary is the receiver canonical v5 over the same retained source.
select tests.assert_eq(:'summary_text'::jsonb->>'summary_version', '5',
  'canonical summary version 5');
select tests.assert_eq(:'summary_text'::jsonb->>'schema_version', '4',
  'canonical summary schema 4');
select tests.assert_eq(
  encode(sha256(convert_to(:'summary_text', 'UTF8')), 'hex'), :'summary_sha',
  'summary digest over exact bytes');
select tests.assert_eq(octet_length(:'summary_text')::text, '7711',
  'canonical summary byte length');
select tests.assert_eq(
  encode(sha256(convert_to(:'raw_text', 'UTF8')), 'hex'), :'raw_sha',
  'raw digest over exact bytes');
select tests.assert_eq(octet_length(:'raw_text')::text, '45958',
  'genuine raw byte length');

-- 3. Preflight, persist and commit under the genuine identity.
set role htp_s14_ingress;
select htp_s14_private.acquire_worker_slot_preflight(:'token', :'delivery_id') as preflight \gset
reset role;
select tests.assert((:'preflight'::jsonb->>'new_admission')::boolean, 'gate reported on');
select tests.assert((:'preflight'::jsonb->>'retry_candidate')::boolean = false,
  'first delivery is not a retry');
select tests.assert_eq(:'preflight'::jsonb->>'website_id', :'website_id', 'preflight website');
select tests.assert_eq(:'preflight'::jsonb->>'fqdn', 'example.com', 'preflight fqdn');

set role htp_s14_proof_writer;
select htp_s14_private.persist_proof_v1(
    tests.proof_context(:'delivery_id'::uuid, :'website_id'::uuid, 1, 'example.com',
                        :'raw_sha', octet_length(:'raw_text'), :'summary_sha'),
    :'summary_text') as proof \gset
reset role;
select tests.assert((:'proof'::jsonb->>'reused')::boolean = false, 'proof not reused');
select (:'proof'::jsonb->>'proof_id') as proof_id \gset

set role htp_s14_ingress;
select htp_s14_private.commit_worker_v1(
    :'token', :'delivery_id'::uuid, :'raw_sha', :'raw_text', :'proof_id'::uuid) as receipt \gset
reset role;
select tests.assert_eq(:'receipt'::jsonb->>'delivery_id', :'delivery_id', 'receipt delivery');
select tests.assert_eq(:'receipt'::jsonb->>'sha256', :'raw_sha', 'receipt sha');
select tests.assert((:'receipt'::jsonb->>'accepted')::boolean, 'receipt accepted');
select tests.assert_eq(:'receipt'::jsonb::text,
  jsonb_build_object('delivery_id', :'delivery_id'::uuid, 'sha256', :'raw_sha', 'accepted', true)::text,
  'receipt exact shape');

-- 4. Stored bytes and provenance are the exact submitted bytes.
select tests.assert_eq(a.raw_report, :'raw_text', 'stored raw bytes exact')
  from public.seosmith_audits a where a.delivery_id = :'delivery_id'::uuid;
select tests.assert_eq(a.sha256, :'raw_sha', 'stored raw digest')
  from public.seosmith_audits a where a.delivery_id = :'delivery_id'::uuid;
select tests.assert_eq(a.raw_bytes::text, octet_length(:'raw_text')::text, 'stored raw length')
  from public.seosmith_audits a where a.delivery_id = :'delivery_id'::uuid;
select tests.assert_eq(a.summary, :'summary_text', 'stored summary bytes exact')
  from public.seosmith_audits a where a.delivery_id = :'delivery_id'::uuid;
select tests.assert_eq(a.summary_sha256, :'summary_sha', 'stored summary digest')
  from public.seosmith_audits a where a.delivery_id = :'delivery_id'::uuid;
select tests.assert_eq(a.ingestion_source, 'worker', 'stored worker source')
  from public.seosmith_audits a where a.delivery_id = :'delivery_id'::uuid;
select tests.assert_eq(a.validation_revision::text, '4', 'stored validation revision')
  from public.seosmith_audits a where a.delivery_id = :'delivery_id'::uuid;
select tests.assert_eq(a.validator_build, 's14-receiver-0.2.0', 'stored validator build')
  from public.seosmith_audits a where a.delivery_id = :'delivery_id'::uuid;
select tests.assert_eq(a.url_profile, 's14-url-1', 'stored url profile')
  from public.seosmith_audits a where a.delivery_id = :'delivery_id'::uuid;
select tests.assert_eq((select count(*)::text from htp_s14_private.pending_proofs), '0',
  'proof consumed');

-- 5. Authorized owner read returns the exact retained/downloaded bytes.
set role authenticated;
select set_config('request.jwt.claims',
  jsonb_build_object('sub', :'owner_id', 'is_anonymous', 'false', 'role', 'authenticated')::text,
  false) as jwt_set \gset
select public.seosmith_audit_detail(:'website_id'::uuid, :'delivery_id'::uuid) as read_result \gset
select tests.assert_eq(:'read_result'::jsonb->>'raw_report', :'raw_text',
  'read raw bytes exact');
select tests.assert_eq(
  encode(sha256(convert_to(:'read_result'::jsonb->>'raw_report', 'UTF8')), 'hex'), :'raw_sha',
  'read raw digest');
select tests.assert_eq(:'read_result'::jsonb->>'raw_bytes', octet_length(:'raw_text')::text,
  'read raw length');
select tests.assert_eq(:'read_result'::jsonb->>'summary', :'summary_text',
  'read summary bytes exact');
select tests.assert_eq(:'read_result'::jsonb->>'summary_sha256', :'summary_sha',
  'read summary digest');
select tests.assert_eq(:'read_result'::jsonb->>'summary_bytes',
  octet_length(:'summary_text')::text, 'read summary byte length');
select tests.assert_eq(:'read_result'::jsonb->>'validation_revision', '4', 'read revision');
select tests.assert_eq(:'read_result'::jsonb->>'url_profile', 's14-url-1', 'read profile');
select tests.assert_eq(:'read_result'::jsonb#>>'{revision_status,revoked_after_acceptance}', 'false',
  'read current status');

-- Nonowner and anonymous are denied on the same retained report.
select set_config('request.jwt.claims',
  jsonb_build_object('sub', :'nonowner_id', 'is_anonymous', 'false')::text, false) as jwt_set \gset
select tests.expect_state('nonowner read denied',
  format('select public.seosmith_audit_detail(%L::uuid, %L::uuid)', :'website_id', :'delivery_id'),
  '42501');
select set_config('request.jwt.claims', '{"is_anonymous":"true"}', false) as jwt_set \gset
select tests.expect_state('anonymous read denied',
  format('select public.seosmith_audit_detail(%L::uuid, %L::uuid)', :'website_id', :'delivery_id'),
  '42501');
reset role;

-- 6. Deliberate loss of the success acknowledgement. The first receipt is
-- discarded; the client retries the same delivery and must be re-acknowledged
-- with the identical receipt, without a second row or a rewritten payload.
select 'receipt discarded' as lost_ack \gset
select tests.assert_eq(:'lost_ack', 'receipt discarded', 'success acknowledgement deliberately lost');

set role htp_s14_ingress;
select htp_s14_private.acquire_worker_slot_preflight(:'token', :'delivery_id') as retry_preflight \gset
reset role;
select tests.assert((:'retry_preflight'::jsonb->>'retry_candidate')::boolean,
  'committed delivery is a retry candidate');

set role htp_s14_ingress;
select htp_s14_private.commit_worker_v1(
    :'token', :'delivery_id'::uuid, :'raw_sha', :'raw_text', :'proof_id'::uuid) as retry_receipt \gset
reset role;
select tests.assert_eq(:'retry_receipt'::jsonb::text,
  jsonb_build_object('delivery_id', :'delivery_id'::uuid, 'sha256', :'raw_sha', 'accepted', true)::text,
  'idempotent retry receipt exact');

-- Different bytes for the same delivery conflict and never rewrite the row.
select :'raw_text' || E'\n' as changed_text,
       encode(sha256(convert_to(:'raw_text' || E'\n', 'UTF8')), 'hex') as changed_sha
\gset
select tests.assert(:'changed_sha' <> :'raw_sha', 'changed bytes change the digest');
set role htp_s14_ingress;
select tests.expect_state('changed bytes conflict',
  format('select htp_s14_private.commit_worker_v1(%L, %L::uuid, %L, %L)',
         :'token', :'delivery_id', :'changed_sha', :'changed_text'), '23505');
reset role;

-- 7. Owner reread after the lost acknowledgement: same exact bytes.
set role authenticated;
select set_config('request.jwt.claims',
  jsonb_build_object('sub', :'owner_id', 'is_anonymous', 'false', 'role', 'authenticated')::text,
  false) as jwt_set \gset
select public.seosmith_audit_detail(:'website_id'::uuid, :'delivery_id'::uuid) as reread_result \gset
select tests.assert_eq(:'reread_result'::jsonb->>'raw_report', :'raw_text',
  'reread raw bytes exact');
select tests.assert_eq(:'reread_result'::jsonb->>'sha256', :'raw_sha', 'reread digest');
select tests.assert_eq(:'reread_result'::jsonb->>'summary', :'summary_text',
  'reread summary bytes exact');
reset role;

-- 8. Exactly one unmodified row and no leaked proof.
select tests.assert_eq((select count(*)::text from public.seosmith_audits
                        where delivery_id = :'delivery_id'::uuid), '1', 'exactly one row');
select tests.assert_eq((select raw_report from public.seosmith_audits
                        where delivery_id = :'delivery_id'::uuid), :'raw_text',
  'no payload rewrite');
select tests.assert_eq((select count(*)::text from htp_s14_private.pending_proofs), '0',
  'no leaked proof');

-- The slot is non-stacking per session: the second preflight reused the single
-- hold, so one release drains it and a second release reports no hold.
set role htp_s14_ingress;
select tests.assert(htp_s14_private.release_worker_slot(), 'slot released');
select tests.assert(not htp_s14_private.release_worker_slot(), 'slot already fully released');
reset role;
select 's14-receipt-e2e ok' as result;
