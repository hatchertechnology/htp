-- Ordinary worker commit -> exact receipt -> authorized owner read.
-- Pinned receiver canonical summary-v5 bytes (fixtures/saved-summary-v5.json),
-- treated by SQL as opaque bounded bytes; the Rust validator owns derivation.
select :'summary' as summary_text, :'summary_sha' as summary_sha
\gset
select tests.assert_eq(:'summary_text'::jsonb->>'summary_version', '5', 'canonical summary version');
select tests.assert_eq(:'summary_text'::jsonb->>'schema_version', '4', 'canonical summary schema');
select tests.assert_eq(encode(sha256(convert_to(:'summary_text', 'UTF8')), 'hex'), :'summary_sha', 'canonical summary digest');
select tests.assert_eq(octet_length(:'summary_text')::text, '7711', 'canonical summary byte length');

set role htp_s14_ingress;
select htp_s14_private.acquire_worker_slot_preflight(:'token', :'delivery_id') as preflight \gset
reset role;
select tests.assert((:'preflight'::jsonb->>'new_admission')::boolean, 'gate reported on');
select tests.assert((:'preflight'::jsonb->>'retry_candidate')::boolean = false, 'first delivery is not retry');
select tests.assert_eq(:'preflight'::jsonb->>'website_id', :'website_id', 'preflight website');
select tests.assert_eq(:'preflight'::jsonb->>'fqdn', 'example.com', 'preflight fqdn');
select tests.assert((:'preflight'::jsonb ? 'retry_candidate'), 'preflight bounded fields');

set role htp_s14_proof_writer;
select htp_s14_private.persist_proof_v1(
    tests.proof_context(:'delivery_id'::uuid, :'website_id'::uuid, 1, 'example.com',
                        :'raw_sha', octet_length(:'raw'), :'summary_sha'),
    :'summary_text') as proof \gset
reset role;
select tests.assert((:'proof'::jsonb->>'reused')::boolean = false, 'proof not reused');
select (:'proof'::jsonb->>'proof_id') as proof_id \gset

set role htp_s14_ingress;
select htp_s14_private.commit_worker_v1(:'token', :'delivery_id'::uuid, :'raw_sha', :'raw', :'proof_id'::uuid) as receipt \gset
reset role;
select tests.assert_eq(:'receipt'::jsonb->>'delivery_id', :'delivery_id', 'receipt delivery');
select tests.assert_eq(:'receipt'::jsonb->>'sha256', :'raw_sha', 'receipt sha');
select tests.assert((:'receipt'::jsonb->>'accepted')::boolean, 'receipt accepted');
select tests.assert_eq(:'receipt'::jsonb::text,
  jsonb_build_object('delivery_id', :'delivery_id'::uuid, 'sha256', :'raw_sha', 'accepted', true)::text,
  'receipt exact shape');

select tests.assert_eq(a.raw_report, :'raw', 'stored raw bytes exact')
  from public.seosmith_audits a where a.delivery_id = :'delivery_id'::uuid;
select tests.assert_eq(a.sha256, :'raw_sha', 'stored digest')
  from public.seosmith_audits a where a.delivery_id = :'delivery_id'::uuid;
select tests.assert_eq(a.raw_bytes::text, octet_length(:'raw')::text, 'stored raw length')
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
select tests.assert_eq(a.wire_version, 's14-wire-1', 'stored wire version')
  from public.seosmith_audits a where a.delivery_id = :'delivery_id'::uuid;
select tests.assert_eq(a.catalog_version, 's14-1', 'stored catalog version')
  from public.seosmith_audits a where a.delivery_id = :'delivery_id'::uuid;
select tests.assert_eq((select count(*)::text from public.seosmith_audits
                        where delivery_id = :'delivery_id'::uuid), '1', 'exactly one row');
select tests.assert_eq((select count(*)::text from htp_s14_private.pending_proofs), '0', 'proof consumed');

-- Authorized original retrieval: same raw bytes, digest and summary.
set role authenticated;
select set_config('request.jwt.claims',
  jsonb_build_object('sub', :'owner_id', 'is_anonymous', 'false', 'role', 'authenticated')::text, false) as jwt_set \gset
select public.seosmith_audit_detail(:'website_id'::uuid, :'delivery_id'::uuid) as read_result \gset
select tests.assert_eq(:'read_result'::jsonb->>'raw_report', :'raw', 'read raw bytes exact');
select tests.assert_eq(:'read_result'::jsonb->>'sha256', :'raw_sha', 'read digest');
select tests.assert_eq(:'read_result'::jsonb->>'summary', :'summary_text', 'read summary');
select tests.assert_eq(:'read_result'::jsonb->>'summary_sha256', :'summary_sha', 'read summary digest');
select tests.assert_eq(:'read_result'::jsonb->>'summary_bytes', '7711', 'read summary byte length');
select tests.assert_eq(:'read_result'::jsonb->>'raw_bytes', octet_length(:'raw')::text, 'read raw byte length');
select tests.assert_eq(:'read_result'::jsonb->>'validation_revision', '4', 'read revision');
select tests.assert_eq(:'read_result'::jsonb->>'url_profile', 's14-url-1', 'read profile');
select tests.assert_eq(:'read_result'::jsonb#>>'{revision_status,revoked_after_acceptance}', 'false', 'read current status');

-- Foreign and anonymous owners are denied on the same authorized report.
select set_config('request.jwt.claims',
  jsonb_build_object('sub', :'nonowner_id', 'is_anonymous', 'false')::text, false) as jwt_set \gset
select tests.expect_state('nonowner read denied',
  format('select public.seosmith_audit_detail(%L::uuid, %L::uuid)', :'website_id', :'delivery_id'), '42501');
select set_config('request.jwt.claims', '{"is_anonymous":"true"}', false) as jwt_set \gset
select tests.expect_state('anonymous read denied',
  format('select public.seosmith_audit_detail(%L::uuid, %L::uuid)', :'website_id', :'delivery_id'), '42501');
reset role;

set role htp_s14_ingress;
select tests.assert(htp_s14_private.release_worker_slot(), 'slot released');
reset role;
select 'worker-commit-read ok' as result;
