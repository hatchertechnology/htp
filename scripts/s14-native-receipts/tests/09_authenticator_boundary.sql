-- Runs over a real connection as the non-superuser Supabase login `authenticator`
-- (member of authenticated/anon/service_role, NOINHERIT). This is the closest
-- local analogue of the PostgREST role assumption path: a SET ROLE to a new
-- NOLOGIN owner must fail, while the existing owner read path still works.
set role authenticated;

select tests.expect_state('authenticated cannot assume commit owner',
  'set role htp_s14_commit_owner', '42501');
select tests.assert(not pg_has_role(current_user, 'htp_s14_commit_owner', 'MEMBER'), 'no inherited owner membership');

select tests.expect_state('authenticated cannot commit',
  format('select htp_s14_private.commit_worker_v1(%L, %L::uuid, %L, %L)',
         :'token', :'delivery_id', :'raw_sha', :'raw'), '42501');
select tests.expect_state('authenticated cannot preflight',
  format('select htp_s14_private.acquire_worker_slot_preflight(%L, %L::uuid)',
         :'token', :'delivery_id'), '42501');
select tests.expect_state('authenticated direct schema4 insert denied',
  tests.audit_insert_sql(:'delivery_id'::uuid, :'website_id'::uuid, :'raw_sha', :'raw', '4', :'raw',
                         octet_length(:'raw'), 's14-receiver-0.2.0', 's14-url-1',
                         '{}', repeat('0', 64), 'worker'), '42501');

-- The one authorized read still returns the exact original bytes and digest.
select set_config('request.jwt.claims',
  jsonb_build_object('sub', :'owner_id', 'is_anonymous', 'false')::text, false) as a \gset
select public.seosmith_audit_detail(:'website_id'::uuid, :'delivery_id'::uuid) as r9 \gset
select tests.assert_eq(:'r9'::jsonb->>'raw_report', :'raw', 'owner read bytes via authenticator');
select tests.assert_eq(:'r9'::jsonb->>'sha256', :'raw_sha', 'owner read digest via authenticator');

select set_config('request.jwt.claims',
  jsonb_build_object('sub', :'nonowner_id', 'is_anonymous', 'false')::text, false) as b \gset
select tests.expect_state('nonowner read denied via authenticator',
  format('select public.seosmith_audit_detail(%L::uuid, %L::uuid)', :'website_id', :'delivery_id'), '42501');

reset role;
select 'authenticator-boundary ok' as result;
