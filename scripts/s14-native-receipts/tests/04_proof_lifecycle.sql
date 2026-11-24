-- Proof persistence: idempotency without expiry extension, different bytes do
-- not reuse a proof, per-binding/global quota, summary/scope/revision denial,
-- DB-clock expiry and expired-only bounded cleanup.
select :'summary' as summary_text, :'summary_sha' as summary_sha
\gset
select gen_random_uuid() as d1 \gset

set role htp_s14_proof_writer;
select htp_s14_private.persist_proof_v1(
    tests.proof_context(:'d1'::uuid, :'website_id'::uuid, 1, 'example.com',
                        :'raw_sha', octet_length(:'raw'), :'summary_sha'),
    :'summary_text') as p1 \gset
select (:'p1'::jsonb->>'proof_id') as p1_id \gset
select htp_s14_private.persist_proof_v1(
    tests.proof_context(:'d1'::uuid, :'website_id'::uuid, 1, 'example.com',
                        :'raw_sha', octet_length(:'raw'), :'summary_sha'),
    :'summary_text') as p1b \gset
select tests.assert((:'p1b'::jsonb->>'reused')::boolean, 'identical persist reused');
select tests.assert_eq(:'p1b'::jsonb->>'proof_id', :'p1'::jsonb->>'proof_id', 'same proof id');
select tests.assert_eq(:'p1b'::jsonb->>'expires_at', :'p1'::jsonb->>'expires_at', 'expiry not extended');

-- Different raw bytes for the same delivery never reuse the proof tuple.
select htp_s14_private.persist_proof_v1(
    tests.proof_context(:'d1'::uuid, :'website_id'::uuid, 1, 'example.com',
                        :'conflict_sha', octet_length(:'raw'), :'summary_sha'),
    :'summary_text') as p2 \gset
select tests.assert((:'p2'::jsonb->>'reused')::boolean = false, 'different bytes new proof');
select tests.assert(:'p2'::jsonb->>'proof_id' <> :'p1'::jsonb->>'proof_id', 'distinct proof id');
select (:'p2'::jsonb->>'proof_id') as p2_id \gset

-- Third pending proof for the same binding exceeds the per-binding cap of 2.
select tests.expect_state('per-binding proof quota',
  format('select htp_s14_private.persist_proof_v1(tests.proof_context(%L::uuid, %L::uuid, 1, %L, %L, octet_length(%L), %L), %L)',
         gen_random_uuid(), :'website_id', 'example.com', :'conflict_sha', :'raw', :'summary_sha', :'summary_text'),
  '53400');
-- Summary/context/revision/scope denials.
select tests.expect_state('summary digest mismatch',
  format('select htp_s14_private.persist_proof_v1(tests.proof_context(%L::uuid, %L::uuid, 1, %L, %L, octet_length(%L), %L), %L)',
         gen_random_uuid(), :'website_id', 'example.com', :'raw_sha', :'raw', repeat('0',64), :'summary_text'),
  '22023');
select tests.expect_state('missing context key',
  format('select htp_s14_private.persist_proof_v1(%L::jsonb, %L)',
         '{"delivery_id":"x"}', :'summary_text'), '22023');
select tests.expect_state('summary over 16 KiB',
  format('select htp_s14_private.persist_proof_v1(tests.proof_context(%L::uuid, %L::uuid, 1, %L, %L, octet_length(%L), %L), %L)',
         gen_random_uuid(), :'website_id', 'example.com', :'raw_sha', :'raw', :'summary_sha', repeat('x', 16385)),
  '22023');
select tests.expect_state('unapproved revision',
  format('select htp_s14_private.persist_proof_v1(tests.proof_context(%L::uuid, %L::uuid, 1, %L, %L, octet_length(%L), %L, 5, %L), %L)',
         gen_random_uuid(), :'website_id', 'example.com', :'raw_sha', :'raw', :'summary_sha', 's14-url-1', :'summary_text'),
  '42501');
select tests.expect_state('wrong scope fqdn',
  format('select htp_s14_private.persist_proof_v1(tests.proof_context(%L::uuid, %L::uuid, 1, %L, %L, octet_length(%L), %L), %L)',
         gen_random_uuid(), :'website_id', 'other.example', :'raw_sha', :'raw', :'summary_sha', :'summary_text'),
  '42501');
reset role;

-- Expiry is evaluated with the DB clock at the commit linearization point.
set role htp_s14_operator;
update htp_s14_private.pending_proofs
  set expires_at = clock_timestamp() - interval '1 second'
  where proof_id = :'p1_id'::uuid;
reset role;
set role htp_s14_ingress;
select htp_s14_private.acquire_worker_slot_preflight(:'token', :'d1'::uuid) as preflight \gset
reset role;
set role htp_s14_ingress;
select tests.expect_state('expired proof cannot commit',
  format('select htp_s14_private.commit_worker_v1(%L, %L::uuid, %L, %L, %L::uuid)',
         :'token', :'d1', :'raw_sha', :'raw', :'p1_id'), '42501');
reset role;
select tests.assert_eq((select count(*)::text from public.seosmith_audits where delivery_id = :'d1'::uuid),
                       '0', 'no row from expired proof');
reset role;

-- Cleanup deletes only expired proofs, bounded to 64.
set role htp_s14_operator;
select tests.expect_state('cleanup batch lower bound',
  'select htp_s14_private.operator_cleanup_expired(0)', '22023');
select tests.expect_state('cleanup batch upper bound',
  'select htp_s14_private.operator_cleanup_expired(65)', '22023');
select htp_s14_private.operator_cleanup_expired(64) as removed \gset
reset role;
select tests.assert(:'removed'::integer >= 1, 'expired proof removed');
select tests.assert(not exists (select 1 from htp_s14_private.pending_proofs where proof_id = :'p1_id'::uuid),
                    'expired proof gone');
select tests.assert(exists (select 1 from htp_s14_private.pending_proofs where proof_id = :'p2_id'::uuid),
                    'valid proof retained');

-- Test reset of remaining valid pending state before the global-cap run.
set role htp_s14_operator;
delete from htp_s14_private.pending_proofs;
reset role;
select tests.assert_eq((select count(*)::text from htp_s14_private.pending_proofs), '0', 'pending reset');

-- Raw binding is independent of the summary digest: a proof with the correct
-- canonical summary but the wrong source digest or source byte length cannot
-- commit. The summary hash proves only the summary.
select gen_random_uuid() as d9 \gset
set role htp_s14_proof_writer;
select htp_s14_private.persist_proof_v1(
    tests.proof_context(:'d9'::uuid, :'website_id'::uuid, 1, 'example.com',
                        repeat('a', 64), octet_length(:'raw'), :'summary_sha'),
    :'summary_text') as pa \gset
select htp_s14_private.persist_proof_v1(
    tests.proof_context(:'d9'::uuid, :'website_id'::uuid, 1, 'example.com',
                        :'raw_sha', octet_length(:'raw') + 1, :'summary_sha'),
    :'summary_text') as pb \gset
reset role;
select (:'pa'::jsonb->>'proof_id') as pa_id \gset
select (:'pb'::jsonb->>'proof_id') as pb_id \gset
set role htp_s14_ingress;
select tests.expect_state('source digest mismatch',
  format('select htp_s14_private.commit_worker_v1(%L, %L::uuid, %L, %L, %L::uuid)',
         :'token', :'d9', :'raw_sha', :'raw', :'pa_id'), '42501');
select tests.expect_state('source length mismatch',
  format('select htp_s14_private.commit_worker_v1(%L, %L::uuid, %L, %L, %L::uuid)',
         :'token', :'d9', :'raw_sha', :'raw', :'pb_id'), '42501');
reset role;
select tests.assert_eq((select count(*)::text from public.seosmith_audits where delivery_id = :'d9'::uuid),
                       '0', 'no row from mismatched source binding');
set role htp_s14_operator;
delete from htp_s14_private.pending_proofs;
reset role;
select tests.assert_eq((select count(*)::text from htp_s14_private.pending_proofs), '0', 'raw-binding proofs cleared');
insert into public.websites (id, owner_id, fqdn)
  select ('00000000-0000-4000-8000-0000000000e' || i)::uuid, :'owner_id'::uuid, 'w' || i || '.example.com'
  from generate_series(1, 5) i;
insert into public.seosmith_bindings (website_id, token_sha256, generation, enabled)
  select ('00000000-0000-4000-8000-0000000000e' || i)::uuid,
         encode(sha256(convert_to('quota-token-' || i || '-000000000000000000', 'UTF8')), 'hex'), 1, true
  from generate_series(1, 5) i;
set role htp_s14_proof_writer;
select count(*) as created from (
  select htp_s14_private.persist_proof_v1(
    tests.proof_context(gen_random_uuid(), w.wid, 1, w.fqdn,
      encode(sha256(convert_to(gen_random_uuid()::text, 'UTF8')), 'hex'),
      octet_length(:'raw'), :'summary_sha'),
    :'summary_text') as p
  from (values
    ('00000000-0000-4000-8000-0000000000e1'::uuid, 'w1.example.com'),
    ('00000000-0000-4000-8000-0000000000e2'::uuid, 'w2.example.com'),
    ('00000000-0000-4000-8000-0000000000e3'::uuid, 'w3.example.com'),
    ('00000000-0000-4000-8000-0000000000e4'::uuid, 'w4.example.com')
  ) w(wid, fqdn)
  cross join generate_series(1, 2)
) s \gset
reset role;
select tests.assert_eq(:'created', '8', 'eight pending proofs created');
select tests.assert_eq((select count(*)::text from htp_s14_private.pending_proofs), '8', 'global pending count');
set role htp_s14_proof_writer;
select tests.expect_state('global proof quota',
  format('select htp_s14_private.persist_proof_v1(tests.proof_context(gen_random_uuid(), %L::uuid, 1, %L, %L, octet_length(%L), %L), %L)',
         '00000000-0000-4000-8000-0000000000e5', 'w5.example.com', :'conflict_sha', :'raw', :'summary_sha', :'summary_text'),
  '53400');
reset role;
-- Clear the qualification-only global-quota state for later files.
set role htp_s14_operator;
delete from htp_s14_private.pending_proofs;
reset role;
select tests.assert_eq((select count(*)::text from htp_s14_private.pending_proofs), '0', 'quota state cleared');

-- Bounded expired-proof refresh (review F2): an identical re-persist after the
-- TTL returns a fresh usable proof instead of a spurious 23505, refreshing the
-- existing scoped row in place so the pending table cannot grow.
select gen_random_uuid() as dref \gset
select replace(:'raw', :'delivery_id', :'dref') as rawref \gset
select encode(sha256(convert_to(:'rawref', 'UTF8')), 'hex') as rawref_sha \gset
set role htp_s14_proof_writer;
select htp_s14_private.persist_proof_v1(
    tests.proof_context(:'dref'::uuid, :'website_id'::uuid, 1, 'example.com',
                        :'rawref_sha', octet_length(:'rawref'), :'summary_sha'),
    :'summary_text') as pref \gset
reset role;
select (:'pref'::jsonb->>'proof_id') as pref_id \gset
set role htp_s14_operator;
update htp_s14_private.pending_proofs
  set expires_at = clock_timestamp() - interval '1 second'
  where proof_id = :'pref_id'::uuid;
reset role;
select count(*) as pending_before_refresh from htp_s14_private.pending_proofs \gset
set role htp_s14_proof_writer;
select htp_s14_private.persist_proof_v1(
    tests.proof_context(:'dref'::uuid, :'website_id'::uuid, 1, 'example.com',
                        :'rawref_sha', octet_length(:'rawref'), :'summary_sha'),
    :'summary_text') as pref2 \gset
reset role;
select tests.assert((:'pref2'::jsonb->>'reused')::boolean = false, 'expired identical not reused');
select tests.assert((:'pref2'::jsonb->>'refreshed')::boolean, 'expired identical refreshed in place');
select tests.assert_eq(:'pref2'::jsonb->>'proof_id', :'pref_id', 'refresh keeps the scoped proof id');
select tests.assert((:'pref2'::jsonb->>'expires_at')::timestamptz > clock_timestamp(), 'refresh grants a live expiry');
select tests.assert_eq((select count(*)::text from htp_s14_private.pending_proofs), :'pending_before_refresh', 'refresh creates no new row');
-- The refreshed proof commits on the ordinary path.
set role htp_s14_ingress;
select htp_s14_private.acquire_worker_slot_preflight(:'token', :'dref'::uuid) as pfref \gset
select htp_s14_private.commit_worker_v1(:'token', :'dref'::uuid, :'rawref_sha', :'rawref', :'pref_id'::uuid) as cref \gset
select tests.assert((:'cref'::jsonb->>'accepted')::boolean, 'refreshed proof commits');
select tests.assert(htp_s14_private.release_worker_slot(), 'slot released after refresh');
reset role;

-- Expired refresh is an admission: it must obey the same live caps as a new
-- proof. A full binding cannot be exceeded by reviving an expired row (R1).
select gen_random_uuid() as dq1 \gset
select gen_random_uuid() as dq2 \gset
select gen_random_uuid() as dq3 \gset
select replace(:'raw', :'delivery_id', :'dq1') as rawq1 \gset
select replace(:'raw', :'delivery_id', :'dq2') as rawq2 \gset
select replace(:'raw', :'delivery_id', :'dq3') as rawq3 \gset
select encode(sha256(convert_to(:'rawq1', 'UTF8')), 'hex') as rawq1_sha \gset
select encode(sha256(convert_to(:'rawq2', 'UTF8')), 'hex') as rawq2_sha \gset
select encode(sha256(convert_to(:'rawq3', 'UTF8')), 'hex') as rawq3_sha \gset
set role htp_s14_proof_writer;
select htp_s14_private.persist_proof_v1(
    tests.proof_context(:'dq1'::uuid, :'website_id'::uuid, 1, 'example.com',
                        :'rawq1_sha', octet_length(:'rawq1'), :'summary_sha'),
    :'summary_text') as pq1 \gset
reset role;
select (:'pq1'::jsonb->>'proof_id') as pq1_id \gset
set role htp_s14_operator;
update htp_s14_private.pending_proofs
  set expires_at = clock_timestamp() - interval '1 second'
  where proof_id = :'pq1_id'::uuid;
reset role;
set role htp_s14_proof_writer;
select htp_s14_private.persist_proof_v1(
    tests.proof_context(:'dq2'::uuid, :'website_id'::uuid, 1, 'example.com',
                        :'rawq2_sha', octet_length(:'rawq2'), :'summary_sha'),
    :'summary_text') as pq2 \gset
select htp_s14_private.persist_proof_v1(
    tests.proof_context(:'dq3'::uuid, :'website_id'::uuid, 1, 'example.com',
                        :'rawq3_sha', octet_length(:'rawq3'), :'summary_sha'),
    :'summary_text') as pq3 \gset
reset role;
select tests.assert_eq(
  (select count(*)::text from htp_s14_private.pending_proofs
    where website_id = :'website_id'::uuid and expires_at > clock_timestamp()),
  '2', 'binding already at live cap');
set role htp_s14_proof_writer;
select tests.expect_state('expired refresh cannot exceed binding cap',
  format('select htp_s14_private.persist_proof_v1(tests.proof_context(%L::uuid, %L::uuid, 1, %L, %L, octet_length(%L), %L), %L)',
         :'dq1', :'website_id', 'example.com', :'rawq1_sha', :'rawq1', :'summary_sha', :'summary_text'),
  '53400');
reset role;
select tests.assert_eq(
  (select count(*)::text from htp_s14_private.pending_proofs where website_id = :'website_id'::uuid),
  '3', 'binding refresh denial leaves rows unchanged');
select tests.assert(
  (select expires_at <= clock_timestamp() from htp_s14_private.pending_proofs where proof_id = :'pq1_id'::uuid),
  'expired row not revived');
-- Unexpired identical reuse is not an admission and remains allowed at the cap.
set role htp_s14_proof_writer;
select htp_s14_private.persist_proof_v1(
    tests.proof_context(:'dq2'::uuid, :'website_id'::uuid, 1, 'example.com',
                        :'rawq2_sha', octet_length(:'rawq2'), :'summary_sha'),
    :'summary_text') as pq2b \gset
reset role;
select tests.assert((:'pq2b'::jsonb->>'reused')::boolean, 'unexpired reuse still allowed at cap');
select tests.assert_eq(:'pq2b'::jsonb->>'proof_id', :'pq2'::jsonb->>'proof_id', 'unexpired reuse keeps proof id');
set role htp_s14_operator;
delete from htp_s14_private.pending_proofs;
reset role;
select tests.assert_eq((select count(*)::text from htp_s14_private.pending_proofs), '0', 'binding quota refresh state cleared');

-- A refresh when eight other live proofs exist cannot make nine globally.
select gen_random_uuid() as dg1 \gset
select replace(:'raw', :'delivery_id', :'dg1') as rawg1 \gset
select encode(sha256(convert_to(:'rawg1', 'UTF8')), 'hex') as rawg1_sha \gset
set role htp_s14_proof_writer;
select htp_s14_private.persist_proof_v1(
    tests.proof_context(:'dg1'::uuid, :'website_id'::uuid, 1, 'example.com',
                        :'rawg1_sha', octet_length(:'rawg1'), :'summary_sha'),
    :'summary_text') as pg1 \gset
reset role;
select (:'pg1'::jsonb->>'proof_id') as pg1_id \gset
set role htp_s14_operator;
update htp_s14_private.pending_proofs
  set expires_at = clock_timestamp() - interval '1 second'
  where proof_id = :'pg1_id'::uuid;
reset role;
set role htp_s14_proof_writer;
select count(*) as created from (
  select htp_s14_private.persist_proof_v1(
    tests.proof_context(gen_random_uuid(), w.wid, 1, w.fqdn,
      encode(sha256(convert_to(gen_random_uuid()::text, 'UTF8')), 'hex'),
      octet_length(:'raw'), :'summary_sha'),
    :'summary_text') as p
  from (values
    ('00000000-0000-4000-8000-0000000000e1'::uuid, 'w1.example.com'),
    ('00000000-0000-4000-8000-0000000000e2'::uuid, 'w2.example.com'),
    ('00000000-0000-4000-8000-0000000000e3'::uuid, 'w3.example.com'),
    ('00000000-0000-4000-8000-0000000000e4'::uuid, 'w4.example.com')
  ) w(wid, fqdn)
  cross join generate_series(1, 2)
) s \gset
reset role;
select tests.assert_eq(:'created', '8', 'eight live proofs for global refresh cap');
select tests.assert_eq(
  (select count(*)::text from htp_s14_private.pending_proofs where expires_at > clock_timestamp()),
  '8', 'global live count at cap');
set role htp_s14_proof_writer;
select tests.expect_state('expired refresh cannot exceed global cap',
  format('select htp_s14_private.persist_proof_v1(tests.proof_context(%L::uuid, %L::uuid, 1, %L, %L, octet_length(%L), %L), %L)',
         :'dg1', :'website_id', 'example.com', :'rawg1_sha', :'rawg1', :'summary_sha', :'summary_text'),
  '53400');
reset role;
select tests.assert_eq(
  (select count(*)::text from htp_s14_private.pending_proofs),
  '9', 'global refresh denial leaves rows unchanged');
select tests.assert(
  (select expires_at <= clock_timestamp() from htp_s14_private.pending_proofs where proof_id = :'pg1_id'::uuid),
  'expired row not revived');
set role htp_s14_operator;
delete from htp_s14_private.pending_proofs;
reset role;
select tests.assert_eq((select count(*)::text from htp_s14_private.pending_proofs), '0', 'global quota refresh state cleared');
select 'proof-lifecycle ok' as result;
