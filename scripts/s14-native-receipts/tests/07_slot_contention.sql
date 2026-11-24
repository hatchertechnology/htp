-- Runs in a second session while run.sh's holder keeps the shared session slot.
set role htp_s14_ingress;
select tests.expect_state('second session cannot acquire the slot',
  format('select htp_s14_private.acquire_worker_slot_preflight(%L, %L::uuid)', :'token', :'delivery_id'),
  '53000');
reset role;
select 'slot-contention ok' as result;
