-- Role separation and execution-identity denial: API principals cannot run
-- private routines, cannot directly insert schema4 rows (even with a genuine
-- proof-shaped payload), and cannot assume a NOLOGIN owner.
select :'summary' as summary_text, :'summary_sha' as summary_sha
\gset
select gen_random_uuid() as d5 \gset

-- 1. Ingress cannot persist a proof; the writer cannot commit or preflight.
set role htp_s14_ingress;
select tests.expect_state('ingress cannot persist',
  format('select htp_s14_private.persist_proof_v1(%L::jsonb, %L)', '{}', '{}'), '42501');
reset role;
set role htp_s14_proof_writer;
select tests.expect_state('writer cannot commit',
  format('select htp_s14_private.commit_worker_v1(%L, %L::uuid, %L, %L)',
         :'token', :'d5', :'raw_sha', :'raw'), '42501');
select tests.expect_state('writer cannot preflight',
  format('select htp_s14_private.acquire_worker_slot_preflight(%L, %L::uuid)', :'token', :'d5'), '42501');
reset role;

-- 2. anon/authenticated/service_role receive no private execute.
set role anon;
select tests.expect_state('anon cannot commit',
  format('select htp_s14_private.commit_worker_v1(%L, %L::uuid, %L, %L)',
         :'token', :'d5', :'raw_sha', :'raw'), '42501');
reset role;
set role authenticated;
select tests.expect_state('authenticated cannot persist',
  format('select htp_s14_private.persist_proof_v1(%L::jsonb, %L)', '{}', '{}'), '42501');
-- A live SET ROLE attempt from the non-superuser authenticator login is in
-- tests/09_authenticator_boundary.sql; here the role graph is asserted directly.
select tests.assert(not pg_has_role('authenticated','htp_s14_commit_owner','MEMBER'), 'authenticated not member of commit owner');
select tests.assert(not pg_has_role('authenticated','htp_s14_guard_owner','MEMBER'), 'authenticated not member of guard owner');
select tests.assert(not pg_has_role('authenticated','htp_s14_proof_writer','MEMBER'), 'authenticated not member of proof writer');
select tests.expect_state('authenticated direct insert denied',
  format('insert into public.seosmith_audits (delivery_id,website_id,fqdn,generation,sha256,report,schema_version,raw_report,raw_bytes,validation_revision,validator_build,wire_version,url_profile,catalog_version,summary,summary_sha256,ingestion_source) values (%L::uuid,%L::uuid,%L,1,%L,%L::jsonb,%L,%L,%s,4,%L,%L,%L,%L,%L::jsonb,%L,%L)',
         :'d5', :'website_id', 'example.com', :'raw_sha', :'raw', '4', :'raw', octet_length(:'raw'),
         's14-receiver-0.2.0', 's14-wire-1', 's14-url-1', 's14-1', :'summary_text', :'summary_sha', 'worker'), '42501');
reset role;

-- 4. service_role has legacy table DML and BYPASSRLS, but no schema4 identity.
set role service_role;
select tests.assert(not pg_has_role('service_role','htp_s14_commit_owner','MEMBER'), 'service_role not member of commit owner');
select tests.assert(not pg_has_role('service_role','htp_s14_guard_owner','MEMBER'), 'service_role not member of guard owner');
select set_config('request.jwt.claims', jsonb_build_object('sub', :'owner_id', 'is_anonymous', 'false')::text, false) as a \gset
select set_config('htp.ingestion_source', 'worker', false) as b \gset
select tests.expect_state('service_role spoofed insert denied',
  tests.audit_insert_sql(:'d5'::uuid, :'website_id'::uuid, :'raw_sha', :'raw', '4', :'raw',
                         octet_length(:'raw'), 's14-receiver-0.2.0', 's14-url-1', :'summary_text', :'summary_sha', 'worker'),
  '42501');
reset role;

-- 5. Direct insert as the commit execution identity: identity/flags cannot be
--    spoofed; only fully consistent provenance is accepted.
set role htp_s14_commit_owner;
select tests.expect_state('source flag cannot be chosen',
  tests.audit_insert_sql(:'d5'::uuid, :'website_id'::uuid, :'raw_sha', :'raw', '4', :'raw',
                         octet_length(:'raw'), 's14-receiver-0.2.0', 's14-url-1', :'summary_text', :'summary_sha', 'admin'),
  '42501');
select tests.expect_state('raw4 parsed1 mismatch',
  tests.audit_insert_sql(:'d5'::uuid, :'website_id'::uuid, :'raw_sha', '{"schema_version":"1"}', '4', :'raw',
                         octet_length(:'raw'), 's14-receiver-0.2.0', 's14-url-1', :'summary_text', :'summary_sha', 'worker'),
  '22023');
select tests.expect_state('digest mismatch',
  tests.audit_insert_sql(:'d5'::uuid, :'website_id'::uuid, repeat('0',64), :'raw', '4', :'raw',
                         octet_length(:'raw'), 's14-receiver-0.2.0', 's14-url-1', :'summary_text', :'summary_sha', 'worker'),
  '22023');
select tests.expect_state('summary mismatch',
  tests.audit_insert_sql(:'d5'::uuid, :'website_id'::uuid, :'raw_sha', :'raw', '4', :'raw',
                         octet_length(:'raw'), 's14-receiver-0.2.0', 's14-url-1', :'summary_text', repeat('0',64), 'worker'),
  '22023');
select tests.expect_state('numeric schema identity rejected',
  tests.audit_insert_sql(:'d5'::uuid, :'website_id'::uuid,
                         encode(sha256(convert_to(replace(:'raw','"schema_version": 4','"schema_version":4.0'), 'UTF8')), 'hex'),
                         replace(:'raw','"schema_version": 4','"schema_version":4.0'), '4',
                         replace(:'raw','"schema_version": 4','"schema_version":4.0'),
                         octet_length(replace(:'raw','"schema_version": 4','"schema_version":4.0')),
                         's14-receiver-0.2.0', 's14-url-1', :'summary_text', :'summary_sha', 'worker'),
  '22023');
select tests.expect_ok('commit owner direct consistent insert',
  tests.audit_insert_sql(:'d5'::uuid, :'website_id'::uuid, :'raw_sha', :'raw', '4', :'raw',
                         octet_length(:'raw'), 's14-receiver-0.2.0', 's14-url-1', :'summary_text', :'summary_sha', 'worker'));
reset role;
select tests.assert_eq((select ingestion_source from public.seosmith_audits where delivery_id = :'d5'::uuid),
                       'worker', 'direct insert source persisted');

-- 6. The guard owner can row-lock but the lock-only UPDATE policy blocks any
--    actual mutation from its latent column-level privilege.
set role htp_s14_guard_owner;
select tests.expect_state('guard owner cannot mutate bindings',
  'update public.seosmith_bindings set enabled = false', '42501');
select tests.expect_state('guard owner cannot mutate gates',
  'update htp_s14_private.gates set enabled = false', '42501');
reset role;

-- 7. Committed schema-4 provenance is append-only: a service_role UPDATE or
--    DELETE is denied (review F3). Legacy rows keep legacy DML.
set role service_role;
select tests.expect_state('service_role cannot update committed schema4 row',
  format('update public.seosmith_audits set raw_report = %L where delivery_id = %L::uuid',
         'tampered', :'delivery_id'), '42501');
select tests.expect_state('service_role cannot delete committed schema4 row',
  format('delete from public.seosmith_audits where delivery_id = %L::uuid', :'delivery_id'), '42501');
reset role;
-- The append-only trigger is row-level and does not fire on TRUNCATE. The
-- prototype revokes TRUNCATE from service_role so the retained provenance table
-- cannot be emptied under the API role (review Pi). This is a static privilege
-- check; no destructive TRUNCATE was executed.
select tests.assert(not has_table_privilege('service_role', 'public.seosmith_audits', 'TRUNCATE'),
                    'service_role cannot truncate audits');
select tests.assert(not has_table_privilege('service_role', 'public.websites', 'TRUNCATE'),
                    'service_role cannot truncate websites');
select tests.assert(not has_table_privilege('service_role', 'public.seosmith_bindings', 'TRUNCATE'),
                    'service_role cannot truncate bindings');
select tests.assert_eq((select raw_report from public.seosmith_audits where delivery_id = :'delivery_id'::uuid),
                       :'raw', 'schema4 row unchanged after denied mutation');
select gen_random_uuid() as dlegacy \gset
insert into public.seosmith_audits
  (delivery_id, website_id, fqdn, generation, sha256, report, schema_version, ingestion_source)
  values (:'dlegacy'::uuid, :'website_id'::uuid, 'example.com', 1, repeat('0',64),
          jsonb_build_object('schema_version', 1), '1', 'legacy');
set role service_role;
select tests.expect_ok('service_role can update a legacy row',
  format('update public.seosmith_audits set raw_report = %L where delivery_id = %L::uuid',
         'legacy-updated', :'dlegacy'));
select tests.expect_ok('service_role can delete a legacy row',
  format('delete from public.seosmith_audits where delivery_id = %L::uuid', :'dlegacy'));
reset role;
select tests.assert(not exists (select 1 from public.seosmith_audits where delivery_id = :'dlegacy'::uuid),
                    'legacy row deleted under legacy semantics');

-- 8. Row-kind identity (review F4): a legacy row with the same delivery, scope
--    and digest must not be acknowledged as a worker success receipt.
select gen_random_uuid() as dkind \gset
select replace(:'raw', :'delivery_id', :'dkind') as rawkind \gset
select encode(sha256(convert_to(:'rawkind', 'UTF8')), 'hex') as rawkind_sha \gset
insert into public.seosmith_audits
  (delivery_id, website_id, fqdn, generation, sha256, report, schema_version, ingestion_source)
  values (:'dkind'::uuid, :'website_id'::uuid, 'example.com', 1, :'rawkind_sha',
          :'rawkind'::jsonb, '1', 'legacy');
set role htp_s14_ingress;
select htp_s14_private.acquire_worker_slot_preflight(:'token', :'dkind'::uuid) as pfk \gset
reset role;
set role htp_s14_proof_writer;
select htp_s14_private.persist_proof_v1(
    tests.proof_context(:'dkind'::uuid, :'website_id'::uuid, 1, 'example.com',
                        :'rawkind_sha', octet_length(:'rawkind'), :'summary_sha'),
    :'summary_text') as pk \gset
reset role;
select (:'pk'::jsonb->>'proof_id') as pk_id \gset
set role htp_s14_ingress;
select tests.expect_state('legacy row is not a worker retry',
  format('select htp_s14_private.commit_worker_v1(%L, %L::uuid, %L, %L, %L::uuid)',
         :'token', :'dkind', :'rawkind_sha', :'rawkind', :'pk_id'), '23505');
select htp_s14_private.release_worker_slot() as relk \gset
reset role;
select tests.assert_eq((select count(*)::text from public.seosmith_audits where delivery_id = :'dkind'::uuid),
                       '1', 'legacy row not replaced');
-- The denied commit does not consume its proof; clear it for later files.
set role htp_s14_operator;
delete from htp_s14_private.pending_proofs where delivery_id = :'dkind'::uuid;
reset role;
select 'role-separation ok' as result;
