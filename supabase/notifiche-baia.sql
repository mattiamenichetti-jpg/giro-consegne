-- Roonito Logistics: notifiche della baia di carico
-- Da incollare UNA volta in Supabase: SQL Editor -> New query -> Run.
-- Crea 3 tabelle (accessibili solo dalla funzione del server, non dall'app) e il controllo ogni minuto.

create table if not exists public.push_iscrizioni (
  endpoint    text primary key,
  driver_id   text not null,
  driver_name text,
  p256dh      text not null,
  auth        text not null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists push_iscrizioni_driver on public.push_iscrizioni (driver_id);

create table if not exists public.push_stato (
  driver_id   text primary key,
  session_key text,
  next_at     timestamptz,
  asked       int default 0
);

create table if not exists public.push_config (
  id    text primary key,
  value jsonb not null
);

-- nessun accesso dall'app (chiave pubblica): solo la funzione del server, che usa la chiave di servizio
alter table public.push_iscrizioni enable row level security;
alter table public.push_stato      enable row level security;
alter table public.push_config     enable row level security;

-- controllo ogni minuto
-- il progetto non dà accesso automatico alle tabelle nuove: lo do solo al server
grant select,insert,update,delete on public.push_config, public.push_iscrizioni, public.push_stato to service_role;
grant select,update on public.baia_stato to service_role;

create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule('baia-notifiche') where exists (select 1 from cron.job where jobname = 'baia-notifiche');
select cron.schedule(
  'baia-notifiche',
  '* * * * *',
  $$ select net.http_post(
       url     := 'https://eozcgkfdjuvvsanvzepq.supabase.co/functions/v1/baia-notifiche',
       headers := '{"Content-Type": "application/json"}'::jsonb,
       body    := '{"action": "tick"}'::jsonb
     ) $$
);
