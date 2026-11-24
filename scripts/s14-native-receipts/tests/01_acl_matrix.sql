-- Static effective-privilege matrix: grants alone are not the boundary; this also
-- asserts the explicit narrow policy targets exist.
select tests.assert(has_schema_privilege('htp_s14_ingress','htp_s14_private','USAGE'), 'ingress private usage');
select tests.assert(has_schema_privilege('htp_s14_proof_writer','htp_s14_private','USAGE'), 'writer private usage');
select tests.assert(not has_schema_privilege('anon','htp_s14_private','USAGE'), 'anon no private usage');
select tests.assert(not has_schema_privilege('authenticated','htp_s14_private','USAGE'), 'authenticated no private usage');
select tests.assert(not has_schema_privilege('service_role','htp_s14_private','USAGE'), 'service_role no private usage');

select tests.assert(has_function_privilege('htp_s14_ingress','htp_s14_private.acquire_worker_slot_preflight(text,uuid)','EXECUTE'), 'ingress preflight');
select tests.assert(has_function_privilege('htp_s14_ingress','htp_s14_private.commit_worker_v1(text,uuid,text,text,uuid)','EXECUTE'), 'ingress commit');
select tests.assert(has_function_privilege('htp_s14_ingress','htp_s14_private.release_worker_slot()','EXECUTE'), 'ingress release');
select tests.assert(not has_function_privilege('htp_s14_ingress','htp_s14_private.persist_proof_v1(jsonb,text)','EXECUTE'), 'ingress no persist');
select tests.assert(not has_function_privilege('htp_s14_ingress','public.seosmith_audit_detail(uuid,uuid)','EXECUTE'), 'ingress no read');

select tests.assert(has_function_privilege('htp_s14_proof_writer','htp_s14_private.persist_proof_v1(jsonb,text)','EXECUTE'), 'writer persist');
select tests.assert(not has_function_privilege('htp_s14_proof_writer','htp_s14_private.commit_worker_v1(text,uuid,text,text,uuid)','EXECUTE'), 'writer no commit');
select tests.assert(not has_function_privilege('htp_s14_proof_writer','htp_s14_private.acquire_worker_slot_preflight(text,uuid)','EXECUTE'), 'writer no preflight');

select tests.assert(not has_function_privilege('anon','htp_s14_private.commit_worker_v1(text,uuid,text,text,uuid)','EXECUTE'), 'anon no commit');
select tests.assert(not has_function_privilege('authenticated','htp_s14_private.persist_proof_v1(jsonb,text)','EXECUTE'), 'authenticated no persist');
select tests.assert(not has_function_privilege('service_role','htp_s14_private.commit_worker_v1(text,uuid,text,text,uuid)','EXECUTE'), 'service_role no commit');
select tests.assert(has_function_privilege('authenticated','public.seosmith_audit_detail(uuid,uuid)','EXECUTE'), 'authenticated read');
select tests.assert(not has_function_privilege('anon','public.seosmith_audit_detail(uuid,uuid)','EXECUTE'), 'anon no read');
select tests.assert(not has_function_privilege('service_role','public.seosmith_audit_detail(uuid,uuid)','EXECUTE'), 'service_role no read');

select tests.assert(not has_table_privilege('htp_s14_ingress','public.seosmith_audits','INSERT'), 'ingress no audit insert');
select tests.assert(not has_table_privilege('htp_s14_proof_writer','public.seosmith_audits','INSERT'), 'writer no audit insert');
select tests.assert(not has_table_privilege('anon','public.seosmith_audits','SELECT'), 'anon no audit select');
select tests.assert(not has_table_privilege('authenticated','public.seosmith_audits','INSERT'), 'authenticated no audit insert');
select tests.assert(has_table_privilege('htp_s14_commit_owner','public.seosmith_audits','INSERT'), 'commit owner audit insert');
select tests.assert(not has_table_privilege('htp_s14_commit_owner','public.seosmith_audits','UPDATE'), 'commit owner no audit update');
select tests.assert(not has_table_privilege('htp_s14_commit_owner','htp_s14_private.gates','UPDATE'), 'commit owner no gate update');
select tests.assert(not has_table_privilege('htp_s14_ingress','htp_s14_private.pending_proofs','SELECT'), 'ingress no pending read');
select tests.assert(not has_table_privilege('htp_s14_proof_writer','htp_s14_private.pending_proofs','DELETE'), 'writer no pending delete');

select tests.assert(not exists (
  select 1 from pg_roles r
  where r.rolname in ('htp_s14_ingress','htp_s14_proof_writer','htp_s14_commit_owner',
                      'htp_s14_proof_owner','htp_s14_guard_owner','htp_s14_operator')
    and (r.rolsuper or r.rolbypassrls or r.rolcreatedb or r.rolcreaterole or r.rolreplication)),
  'no privileged role attributes');
select tests.assert((select rolconnlimit from pg_roles where rolname='htp_s14_ingress') = 1, 'ingress connlimit1');
select tests.assert((select rolconnlimit from pg_roles where rolname='htp_s14_proof_writer') = 1, 'writer connlimit1');
select tests.assert(not exists (
  select 1 from pg_auth_members m join pg_roles r on r.oid = m.member where r.rolname like 'htp_s14_%'),
  's14 roles hold no memberships');
select tests.assert(not exists (
  select 1 from pg_auth_members m join pg_roles r on r.oid = m.roleid where r.rolname like 'htp_s14_%'),
  's14 roles grant no memberships');

select tests.assert(not exists (
  select 1 from pg_policies p
  where p.schemaname || '.' || p.tablename like 'public.%'
    and p.roles && array['anon','authenticated','service_role']::name[]),
  'no public-table policy targets api roles');

select 'acl-matrix ok' as result;
