-- Signed-in owners may READ (never write) their own client row and calls.
-- sign-in, /account, /setup, /phone-setup and the dashboard all read through
-- the browser with the user's token; without these, RLS returns 0 rows and
-- every paying customer sees "we couldn't find your account".
drop policy if exists "owner reads own client" on public.clients;
create policy "owner reads own client" on public.clients
  for select to authenticated using (owner_user_id = auth.uid());

drop policy if exists "owner reads own calls" on public.calls;
create policy "owner reads own calls" on public.calls
  for select to authenticated
  using (client_uuid in (select id from public.clients where owner_user_id = auth.uid()));
