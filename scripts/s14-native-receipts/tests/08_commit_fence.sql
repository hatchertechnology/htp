-- A fresh session that never acquired the pinned slot must not commit.
select gen_random_uuid() as d8 \gset
set role htp_s14_ingress;
select tests.expect_state('commit without the pinned session slot is denied',
  format('select htp_s14_private.commit_worker_v1(%L, %L::uuid, %L, %L)',
         :'token', :'d8', :'raw_sha', :'raw'), '42501');
reset role;
select 'commit-fence ok' as result;
