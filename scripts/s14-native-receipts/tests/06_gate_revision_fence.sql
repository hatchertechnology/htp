-- Operator gate/revision state gates new rows only; committed reads keep the
-- original bytes and expose a separate current-revocation annotation.
select gen_random_uuid() as d6 \gset
select replace(:'raw', :'delivery_id', :'d6') as raw6 \gset
select encode(sha256(convert_to(:'raw6', 'UTF8')), 'hex') as raw6_sha \gset
select :'summary' as summary_text, :'summary_sha' as summary_sha
\gset

set role htp_s14_ingress;
select htp_s14_private.acquire_worker_slot_preflight(:'token', :'d6'::uuid) as preflight \gset
reset role;
set role htp_s14_proof_writer;
select htp_s14_private.persist_proof_v1(
    tests.proof_context(:'d6'::uuid, :'website_id'::uuid, 1, 'example.com',
                        :'raw6_sha', octet_length(:'raw6'), :'summary_sha'),
    :'summary_text') as p6 \gset
reset role;
select (:'p6'::jsonb->>'proof_id') as p6_id \gset

-- DB gate off: a warmed genuine proof cannot create a row.
set role htp_s14_operator;
select htp_s14_private.operator_set_gate('new_admission', false);
reset role;
set role htp_s14_ingress;
select tests.expect_state('gate off denies new row',
  format('select htp_s14_private.commit_worker_v1(%L, %L::uuid, %L, %L, %L::uuid)',
         :'token', :'d6', :'raw6_sha', :'raw6', :'p6_id'), '42501');
reset role;
select tests.assert_eq((select count(*)::text from public.seosmith_audits where delivery_id = :'d6'::uuid),
                       '0', 'gate off no row');

-- Revision revoked: still denied for a new row.
set role htp_s14_operator;
select htp_s14_private.operator_set_gate('new_admission', true);
select htp_s14_private.operator_set_revision(4, 's14-url-1', true, true);
reset role;
set role htp_s14_ingress;
select tests.expect_state('revoked revision denies new row',
  format('select htp_s14_private.commit_worker_v1(%L, %L::uuid, %L, %L, %L::uuid)',
         :'token', :'d6', :'raw6_sha', :'raw6', :'p6_id'), '42501');
reset role;
select tests.assert_eq((select count(*)::text from public.seosmith_audits where delivery_id = :'d6'::uuid),
                       '0', 'revoked revision no row');

-- Restore and commit the still-pending proof.
set role htp_s14_operator;
select htp_s14_private.operator_set_revision(4, 's14-url-1', true, false);
reset role;
set role htp_s14_ingress;
select htp_s14_private.commit_worker_v1(:'token', :'d6'::uuid, :'raw6_sha', :'raw6', :'p6_id'::uuid) as c6 \gset
select tests.assert((:'c6'::jsonb->>'accepted')::boolean, 'commit after restore');
select htp_s14_private.acquire_worker_slot_preflight(:'token', :'d6'::uuid) as retry_preflight \gset
reset role;
select tests.assert((:'retry_preflight'::jsonb->>'retry_candidate')::boolean, 'preflight flags committed retry');

-- Post-acceptance revocation: original bytes and summary stay immutable; the
-- read exposes a separate current-status annotation.
set role htp_s14_operator;
select htp_s14_private.operator_set_revision(4, 's14-url-1', true, true);
reset role;
set role authenticated;
select set_config('request.jwt.claims',
  jsonb_build_object('sub', :'owner_id', 'is_anonymous', 'false')::text, false) as a \gset
select public.seosmith_audit_detail(:'website_id'::uuid, :'d6'::uuid) as r6 \gset
select tests.assert_eq(:'r6'::jsonb->>'raw_report', :'raw6', 'read bytes unchanged after revoke');
select tests.assert_eq(:'r6'::jsonb->>'sha256', :'raw6_sha', 'read digest unchanged after revoke');
select tests.assert_eq(:'r6'::jsonb#>>'{revision_status,revoked_after_acceptance}', 'true', 'revocation annotation');
select tests.assert_eq(:'r6'::jsonb->>'validation_revision', '4', 'original revision retained');
reset role;

-- The admission fence must lock the proof's own (revision, profile) tuple rather
-- than a fixed (4,'s14-url-1') (review F1). At this point (4,'s14-url-1') is
-- still revoked from the post-acceptance step above, while the seed's
-- (4,'s14-url-old') is approved.
select gen_random_uuid() as da \gset
select replace(:'raw', :'delivery_id', :'da') as rawa \gset
select encode(sha256(convert_to(:'rawa', 'UTF8')), 'hex') as rawa_sha \gset
select gen_random_uuid() as db \gset
select replace(:'raw', :'delivery_id', :'db') as rawb \gset
select encode(sha256(convert_to(:'rawb', 'UTF8')), 'hex') as rawb_sha \gset

set role htp_s14_proof_writer;
select htp_s14_private.persist_proof_v1(
    tests.proof_context(:'da'::uuid, :'website_id'::uuid, 1, 'example.com',
                        :'rawa_sha', octet_length(:'rawa'), :'summary_sha', 4, 's14-url-old'),
    :'summary_text') as pa \gset
select htp_s14_private.persist_proof_v1(
    tests.proof_context(:'db'::uuid, :'website_id'::uuid, 1, 'example.com',
                        :'rawb_sha', octet_length(:'rawb'), :'summary_sha', 4, 's14-url-old'),
    :'summary_text') as pb \gset
reset role;
select (:'pa'::jsonb->>'proof_id') as pa_id \gset
select (:'pb'::jsonb->>'proof_id') as pb_id \gset

-- The proof's own tuple is approved (and the default tuple is revoked), so the
-- chain still commits. Before the fix the hard-coded revoked default denied it.
set role htp_s14_ingress;
select htp_s14_private.commit_worker_v1(:'token', :'da'::uuid, :'rawa_sha', :'rawa', :'pa_id'::uuid) as ca \gset
select tests.assert((:'ca'::jsonb->>'accepted')::boolean, 'own approved tuple commits while default is revoked');
reset role;
select tests.assert_eq(a.url_profile, 's14-url-old', 'stored profile is the proof tuple')
  from public.seosmith_audits a where a.delivery_id = :'da'::uuid;

-- The proof's own tuple is revoked: a warmed proof for it is denied even though
-- no other tuple changed. Restoring it admits the still-pending proof.
set role htp_s14_operator;
select htp_s14_private.operator_set_revision(4, 's14-url-old', true, true);
reset role;
set role htp_s14_ingress;
select tests.expect_state('own revoked tuple denies new row',
  format('select htp_s14_private.commit_worker_v1(%L, %L::uuid, %L, %L, %L::uuid)',
         :'token', :'db', :'rawb_sha', :'rawb', :'pb_id'), '42501');
reset role;
select tests.assert_eq((select count(*)::text from public.seosmith_audits where delivery_id = :'db'::uuid),
                       '0', 'own revoked tuple no row');
set role htp_s14_operator;
select htp_s14_private.operator_set_revision(4, 's14-url-old', true, false);
reset role;
set role htp_s14_ingress;
select htp_s14_private.commit_worker_v1(:'token', :'db'::uuid, :'rawb_sha', :'rawb', :'pb_id'::uuid) as cb \gset
select tests.assert((:'cb'::jsonb->>'accepted')::boolean, 'own restored tuple commits');
reset role;

-- Restore admission for any later file.
set role htp_s14_operator;
select htp_s14_private.operator_set_gate('new_admission', true);
select htp_s14_private.operator_set_revision(4, 's14-url-1', true, false);
reset role;
set role htp_s14_ingress;
select tests.assert(htp_s14_private.release_worker_slot(), 'slot released');
reset role;
select 'gate-revision-fence ok' as result;
