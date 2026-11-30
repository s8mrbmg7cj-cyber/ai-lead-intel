-- 2026-11-30: tables used by api/twilio-webhook.js and api/vapi-webhook.js
-- (they were missing after the DB rebuild, so Twilio status callbacks 500'd),
-- plus clients.phone_setup_method used by phone-setup.html / dashboard-app.html.
create table if not exists public.ali_accounts (
  id uuid primary key default gen_random_uuid(),
  client_uuid uuid,
  phone_number text unique,
  created_at timestamptz default now()
);
create table if not exists public.ali_calls (
  id uuid primary key default gen_random_uuid(),
  account_id uuid references public.ali_accounts(id) on delete cascade,
  vapi_call_id text, caller_number text, status text,
  is_after_hours boolean, started_at timestamptz, duration_sec integer,
  recovered boolean default false, recovered_at timestamptz, response_sec integer,
  created_at timestamptz default now()
);
create table if not exists public.ali_sms_messages (
  id uuid primary key default gen_random_uuid(),
  account_id uuid references public.ali_accounts(id) on delete cascade,
  twilio_sid text, direction text, contact_number text, status text,
  related_call_id uuid, created_at timestamptz default now()
);
create index if not exists ali_sms_messages_sid on public.ali_sms_messages(twilio_sid);
create table if not exists public.ali_events (
  id uuid primary key default gen_random_uuid(),
  account_id uuid references public.ali_accounts(id) on delete cascade,
  event_type text, title text, subtitle text, created_at timestamptz default now()
);
create table if not exists public.ali_system_status (
  id uuid primary key default gen_random_uuid(),
  account_id uuid, component text, status text, detail text,
  updated_at timestamptz default now(),
  unique (account_id, component)
);
alter table public.ali_accounts enable row level security;
alter table public.ali_calls enable row level security;
alter table public.ali_sms_messages enable row level security;
alter table public.ali_events enable row level security;
alter table public.ali_system_status enable row level security;
alter table public.clients add column if not exists phone_setup_method text;
-- backfill: every existing client number becomes an ali_account
insert into public.ali_accounts (client_uuid, phone_number)
  select id, twilio_number from public.clients where twilio_number is not null
  on conflict (phone_number) do nothing;
create or replace function public.ali_sync_account() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.twilio_number is not null then
    insert into public.ali_accounts (client_uuid, phone_number) values (new.id, new.twilio_number)
    on conflict (phone_number) do update set client_uuid = excluded.client_uuid;
  end if;
  return new;
end $$;
drop trigger if exists clients_ali_sync on public.clients;
create trigger clients_ali_sync after insert or update of twilio_number on public.clients
  for each row execute function public.ali_sync_account();
notify pgrst, 'reload schema';
select 'ok' as done;
