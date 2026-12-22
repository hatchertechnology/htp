-- Real user monitoring: a public key that names the website in the page tag,
-- and a switch. The key is generated here and cannot be chosen by a client.
alter table public.websites
  add column rum_key text unique,
  add column rum_enabled boolean not null default false,
  add constraint websites_rum_key_valid check (rum_key is null or rum_key ~ '^[0-9a-f]{32}$'),
  add constraint websites_rum_enabled_has_key check (not rum_enabled or rum_key is not null);

-- The owner turns the feature on or off. Zero rows for anyone else.
create function public.set_website_rum(p_website_id uuid, p_enabled boolean)
returns table(enabled boolean, key text)
language sql volatile security definer set search_path = ''
as $$
  update public.websites w
     set rum_enabled = p_enabled,
         rum_key = case when p_enabled then coalesce(w.rum_key, replace(gen_random_uuid()::text, '-', '')) else w.rum_key end
   where w.id = p_website_id
     and w.owner_id = (select auth.uid())
     and (select auth.jwt()->>'is_anonymous') = 'false'
  returning w.rum_enabled, w.rum_key
$$;
revoke all on function public.set_website_rum(uuid, boolean) from public, anon, authenticated, service_role;
grant execute on function public.set_website_rum(uuid, boolean) to authenticated;

-- The API resolves a page tag's key to its website. Enabled websites only.
create function public.rum_site(p_key text)
returns table(id uuid, fqdn text)
language sql stable security definer set search_path = ''
as $$
  select w.id, w.fqdn from public.websites w where w.rum_key = p_key and w.rum_enabled
$$;
revoke all on function public.rum_site(text) from public, anon, authenticated, service_role;
grant execute on function public.rum_site(text) to service_role;
