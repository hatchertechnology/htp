\if :{?w1c8e_local_only}
\else
\echo Use seed.sh for the dedicated local container
SELECT 1/0;
\quit
\endif
-- Dedicated local PG17 stack only. run.sh adds :owner_id with `scripts/platform/stack.sh person`.
-- The hash belongs to a token made for one run; never use it outside tests.
-- The last three websites are for the scan queue checks.
insert into public.websites(id,owner_id,fqdn) values
  ('11111111-1111-4111-8111-111111111111', :'owner_id', 'www.kerryhatcher.com'),
  ('22222222-2222-4222-8222-222222222222', :'owner_id', 'fixture.example'),
  ('44444444-4444-4444-8444-444444444444', :'owner_id', 'restart.example'),
  ('55555555-5555-4555-8555-555555555555', :'owner_id', 'stop.example'),
  ('66666666-6666-4666-8666-666666666666', :'owner_id', 'unasked.example');
insert into public.seosmith_workers(name,token_sha256) values ('w1c8e', :'worker_token_sha256');
update public.seosmith_s14_validators
set enabled = true
where revision = 's14-wire-2/full-population-1/evidence-v1/families-v1';
