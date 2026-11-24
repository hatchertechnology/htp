-- Exact committed retry acknowledges the original commit with gates off and the
-- validator revision revoked; different bytes / whitespace for the same UUID
-- conflict and never normalize, rehash or insert. Uses the row committed in 02.
set role htp_s14_ingress;
select htp_s14_private.acquire_worker_slot_preflight(:'token', :'delivery_id') as preflight \gset
reset role;
select tests.assert((:'preflight'::jsonb->>'retry_candidate')::boolean, 'committed delivery seen as retry');

-- Operator turns admission off and revokes the validator revision; the exact
-- committed retry is still acknowledged, with no new row or mutation.
set role htp_s14_operator;
select htp_s14_private.operator_set_gate('new_admission', false);
select htp_s14_private.operator_set_revision(4, 's14-url-1', true, true);
reset role;

set role htp_s14_ingress;
select htp_s14_private.commit_worker_v1(:'token', :'delivery_id'::uuid, :'raw_sha', :'raw') as retry \gset
select tests.assert((:'retry'::jsonb->>'accepted')::boolean, 'retry accepted');
select tests.assert_eq(:'retry'::jsonb->>'sha256', :'raw_sha', 'retry digest');
select tests.assert_eq(:'retry'::jsonb::text,
  jsonb_build_object('delivery_id', :'delivery_id'::uuid, 'sha256', :'raw_sha', 'accepted', true)::text,
  'retry receipt exact');

-- Same UUID, different saved bytes: conflict, no second row.
select tests.expect_state('different bytes conflict',
  format('select htp_s14_private.commit_worker_v1(%L, %L::uuid, %L, %L)',
         :'token', :'delivery_id', :'conflict_sha', :'conflict'), '23505');

-- A whitespace-only change is still different bytes and must conflict.
select :'raw' || E'\n' as ws,
       encode(sha256(convert_to(:'raw' || E'\n', 'UTF8')), 'hex') as ws_sha
\gset
select tests.assert(:'ws_sha' <> :'raw_sha', 'whitespace changes the digest');
select tests.expect_state('whitespace conflict',
  format('select htp_s14_private.commit_worker_v1(%L, %L::uuid, %L, %L)',
         :'token', :'delivery_id', :'ws_sha', :'ws'), '23505');
reset role;

select tests.assert_eq((select count(*)::text from public.seosmith_audits), '1', 'still exactly one row');
select tests.assert_eq((select raw_report from public.seosmith_audits limit 1), :'raw', 'no payload rewrite');
select tests.assert_eq((select count(*)::text from htp_s14_private.pending_proofs), '0', 'no leaked proof');

-- Restore operator state for later files.
set role htp_s14_operator;
select htp_s14_private.operator_set_gate('new_admission', true);
select htp_s14_private.operator_set_revision(4, 's14-url-1', true, false);
reset role;
set role htp_s14_ingress;
select tests.assert(htp_s14_private.release_worker_slot(), 'slot released');
reset role;
select 'idempotency-conflict ok' as result;
