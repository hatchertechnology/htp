-- Synthetic ordinary-worker/owner/nonowner seed for the disposable prototype.
-- No production data, secrets or hosted identities are used. The worker token is
-- a fixed test bearer value; only its SHA-256 is persisted.
insert into public.websites (id, owner_id, fqdn)
  values (:'website_id'::uuid, :'owner_id'::uuid, 'example.com');

insert into public.seosmith_bindings (website_id, token_sha256, generation, enabled)
  values (:'website_id'::uuid, encode(sha256(convert_to(:'token', 'UTF8')), 'hex'), 1, true);

-- Default-disabled admission is opened only for the qualification run.
insert into htp_s14_private.gates (name, enabled)
  values ('new_admission', true);

insert into htp_s14_private.revisions (revision, profile, approved, revoked)
  values (4, 's14-url-1', true, false),
         (5, 's14-url-1', false, false),
         (4, 's14-url-old', true, false);

select 'seed ok' as seed;
