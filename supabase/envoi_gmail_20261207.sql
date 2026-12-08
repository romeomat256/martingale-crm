-- Envoi des devis et factures depuis la boîte Gmail de Martingale, PDF joint.
-- Le CRM dépose le mail dans crm_outbox. Le script Google de la boîte (installerEnvoi) passe chaque minute,
-- prend les mails en attente par la fonction gmail-outbox et les envoie avec GmailApp : le mail part de ton
-- adresse et se range dans tes « Envoyés ».
-- Jamais de double envoi : un mail pris par le script et resté sans réponse 10 minutes passe en erreur
-- (« à vérifier dans tes Envoyés »), il n'est pas repris automatiquement.

create table if not exists public.crm_outbox (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid(),
  created_by uuid default auth.uid(),
  doc_num text,
  prospect_id uuid,
  to_email text not null check (to_email ~* '^\s*[^@\s,;]+@[^@\s,;]+\.[a-z]{2,}\s*(,\s*[^@\s,;]+@[^@\s,;]+\.[a-z]{2,}\s*){0,4}$'),
  subject text not null check (length(subject) between 1 and 300),
  body text not null check (length(body) between 1 and 20000),
  filename text not null check (filename ~ '\.pdf$' and length(filename) <= 120),
  pdf_base64 text not null check (left(pdf_base64, 5) = 'JVBER' and length(pdf_base64) <= 14000000),
  status text not null default 'pending' check (status in ('pending', 'sending', 'sent', 'error', 'cancelled')),
  error text,
  mailbox text,
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  sent_at timestamptz
);
create index if not exists crm_outbox_status on public.crm_outbox (status, created_at);
create index if not exists crm_outbox_doc on public.crm_outbox (doc_num);

alter table public.crm_outbox enable row level security;
revoke all on public.crm_outbox from anon;
drop policy if exists own_data on public.crm_outbox;
create policy own_data on public.crm_outbox for all to authenticated
  using (user_id = coalesce((select public.crm_owner_id()), (select auth.uid())))
  with check (user_id = coalesce((select public.crm_owner_id()), (select auth.uid())));
grant select, insert on public.crm_outbox to authenticated;
-- Seule modification permise depuis le CRM : annuler un mail encore en attente.
grant update (status) on public.crm_outbox to authenticated;

drop trigger if exists crm_set_owner on public.crm_outbox;
create trigger crm_set_owner before insert on public.crm_outbox for each row execute function public.crm_set_owner();

create or replace function public.crm_outbox_guard() returns trigger
language plpgsql set search_path = pg_catalog, public as $$
begin
  if current_user in ('authenticated', 'anon') and tg_op = 'UPDATE'
     and not (old.status = 'pending' and new.status = 'cancelled') then
    raise exception 'Seul un mail en attente peut être annulé.';
  end if;
  if tg_op = 'INSERT' and current_user in ('authenticated', 'anon') then
    new.status := 'pending'; new.error := null; new.mailbox := null; new.claimed_at := null; new.sent_at := null;
  end if;
  return new;
end $$;
drop trigger if exists crm_outbox_guard on public.crm_outbox;
create trigger crm_outbox_guard before insert or update on public.crm_outbox for each row execute function public.crm_outbox_guard();

-- Appelée par la fonction gmail-outbox (clé du service) à chaque passage du script.
create or replace function public.crm_outbox_claim(p_mailbox text, p_limit integer default 3)
returns setof public.crm_outbox
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  insert into public.crm_sync_state(key, value, updated_at)
  values ('gmail_envoi', jsonb_build_object('mailbox', p_mailbox), now())
  on conflict (key) do update set value = excluded.value, updated_at = now();

  update public.crm_outbox set status = 'error',
         error = 'Pas de confirmation du script Gmail. Vérifie dans tes Envoyés avant de renvoyer.'
   where status = 'sending' and claimed_at < now() - interval '10 minutes';

  return query
  update public.crm_outbox o set status = 'sending', claimed_at = now(), mailbox = p_mailbox
   where o.id in (select x.id from public.crm_outbox x
                   where x.status = 'pending' and x.created_at > now() - interval '2 days'
                   order by x.created_at limit greatest(1, least(p_limit, 5))
                   for update skip locked)
  returning o.*;
end $$;
revoke all on function public.crm_outbox_claim(text, integer) from public, anon, authenticated;
grant execute on function public.crm_outbox_claim(text, integer) to service_role;

create or replace function public.crm_outbox_done(p_id uuid, p_ok boolean, p_error text default null)
returns void
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  update public.crm_outbox
     set status = case when p_ok then 'sent' else 'error' end,
         sent_at = case when p_ok then now() end,
         error = case when p_ok then null else left(coalesce(p_error, 'Erreur Gmail'), 500) end
   where id = p_id and status = 'sending';
end $$;
revoke all on function public.crm_outbox_done(uuid, boolean, text) from public, anon, authenticated;
grant execute on function public.crm_outbox_done(uuid, boolean, text) to service_role;

-- Pour le CRM : la boîte qui envoie et son dernier passage.
create or replace function public.crm_gmail_sender()
returns jsonb
language sql stable security definer set search_path = pg_catalog, public as $$
  select coalesce((select jsonb_build_object('mailbox', value->>'mailbox', 'seen_at', updated_at)
                     from public.crm_sync_state where key = 'gmail_envoi'), '{}'::jsonb)
$$;
revoke all on function public.crm_gmail_sender() from public, anon;
grant execute on function public.crm_gmail_sender() to authenticated;

-- 08/12 : signature. Le mail part avec la signature Gmail de la boîte ; celle du CRM sert de secours.
alter table public.crm_outbox add column if not exists signature_text text check (signature_text is null or length(signature_text) <= 2000);
