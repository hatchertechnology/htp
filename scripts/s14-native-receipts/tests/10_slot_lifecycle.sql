-- Session slot lifecycle (review F5): a repeated preflight in one session must
-- not stack advisory holds, and one release must free the slot for reuse.
set role htp_s14_ingress;
select htp_s14_private.acquire_worker_slot_preflight(:'token', :'delivery_id') as p1 \gset
select htp_s14_private.acquire_worker_slot_preflight(:'token', :'delivery_id') as p2 \gset
select tests.assert_eq(
  (select count(*)::text from pg_locks l
    where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted and l.objsubid = 1
      and l.classid = ((hashtextextended('htp-s14-worker-slot-v1', 0) >> 32) & 4294967295)::oid
      and l.objid   = (hashtextextended('htp-s14-worker-slot-v1', 0) & 4294967295)::oid),
  '1', 'one hold after two preflights');
select tests.assert(htp_s14_private.release_worker_slot(), 'first release reports a hold');
select tests.assert_eq(
  (select count(*)::text from pg_locks l
    where l.locktype = 'advisory' and l.pid = pg_backend_pid() and l.granted and l.objsubid = 1
      and l.classid = ((hashtextextended('htp-s14-worker-slot-v1', 0) >> 32) & 4294967295)::oid
      and l.objid   = (hashtextextended('htp-s14-worker-slot-v1', 0) & 4294967295)::oid),
  '0', 'no hold after one release');
select tests.assert(not htp_s14_private.release_worker_slot(), 'second release reports no hold');
-- Full release means a later request in the same pinned session can reacquire.
select htp_s14_private.acquire_worker_slot_preflight(:'token', :'delivery_id') as p3 \gset
select tests.assert(htp_s14_private.release_worker_slot(), 'reacquire then release');
reset role;
select 'slot-lifecycle ok' as result;
