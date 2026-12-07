-- Commandes : toute commande passée y figure, avec ses paiements.
-- Chaque virement rapproché d'un client crée (ou complète) la commande de son devis, même si le devis
-- est déjà facturé. Un virement ne compte qu'une fois (index unique sur payments.bank_receipt_id).
-- Devis retrouvé dans cet ordre : devis rapproché ; devis d'origine de la facture rapprochée (ou devis
-- de la fiche au même montant) ; numéro de devis cité dans le libellé ; seul devis en cours de la fiche,
-- daté d'avant le virement.

create unique index if not exists payments_bank_receipt_uniq on public.payments (bank_receipt_id) where bank_receipt_id is not null;

create or replace function public.crm_receipt_quote(p_id bigint) returns text
language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare
  r public.bank_receipts%rowtype;
  d public.documents%rowtype;
  v text;
  v_n int;
  v_dead constant text[] := array['Remplacé','Doublon','Abandonné','Refusé','Annulée'];
begin
  select * into r from public.bank_receipts where id = p_id;
  if not found then return null; end if;

  if r.document_num is not null then
    select * into d from public.documents where user_id = r.user_id and num = r.document_num
      order by (invoice_issued_at is not null) desc, created_at desc limit 1;
    if d.type = 'DEV' then return d.num; end if;
    if d.id is not null then
      v := nullif(d.invoice_snapshot ->> 'sourceQuoteNum', '');
      if v is not null and exists (select 1 from public.documents x where x.user_id = r.user_id and x.num = v and x.type = 'DEV') then return v; end if;
      select x.num into v from public.documents x
       where x.user_id = r.user_id and x.type = 'DEV' and x.prospect_id = coalesce(d.prospect_id, r.prospect_id)
         and abs(coalesce(x.ttc, 0) - coalesce(d.ttc, 0)) <= 0.05 and not (coalesce(x.statut, '') = any(v_dead))
       order by x.created_at desc limit 1;
      if v is not null then return v; end if;
    end if;
  end if;

  for v in select m[1] from regexp_matches(coalesce(r.label, '') || ' ' || coalesce(r.match_note, ''), '(DEV-[0-9]{6}-[0-9]{3})', 'g') m loop
    if exists (select 1 from public.documents x where x.user_id = r.user_id and x.num = v and x.type = 'DEV') then return v; end if;
  end loop;

  if r.prospect_id is not null then
    select count(*), min(x.num) into v_n, v from public.documents x
     where x.user_id = r.user_id and x.type = 'DEV' and x.prospect_id = r.prospect_id
       and coalesce(x.statut, '') in ('Envoyé', 'Accepté', 'Facturé')
       and x.created_at <= r.date + interval '1 day'
       and r.amount <= coalesce(x.ttc, 0) * 1.15;
    if v_n = 1 then return v; end if;
  end if;
  return null;
end $$;
revoke all on function public.crm_receipt_quote(bigint) from public, anon, authenticated;

-- Commande et paiement d'un virement rapproché. Sans effet si le paiement est déjà inscrit.
create or replace function public.crm_receipt_order(p_id bigint) returns uuid
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  r public.bank_receipts%rowtype;
  d public.documents%rowtype;
  v_quote text;
  v_order uuid;
begin
  select * into r from public.bank_receipts where id = p_id;
  if not found or r.status <> 'rapproche' then return null; end if;
  select order_id into v_order from public.payments where bank_receipt_id = p_id;
  if v_order is not null then return v_order; end if;

  v_quote := public.crm_receipt_quote(p_id);
  if v_quote is null then return null; end if;
  select * into d from public.documents where user_id = r.user_id and num = v_quote and type = 'DEV' order by created_at desc limit 1;

  select o.id into v_order from public.orders o
   where o.user_id = r.user_id and o.quote_num = v_quote and coalesce(o.operation_category, '') <> 'shopify'
   order by o.created_at limit 1;

  if v_order is null then
    if auth.uid() is null then perform set_config('crm.actor', 'Paiement reçu en banque', true); end if;
    insert into public.orders (user_id, quote_num, devis_id, prospect_id, contact, prod_name, prod_id, qty, total_ttc, total_ht, tva, statut,
      client_name, company, contact_name, email, tel, billing_address, shipping_address, delivery_dept, validity, line_items,
      subtotal_brut_ht, subtotal_ht, global_discount_pct, global_discount_amount_ht, shipping_ht, shipping_mode,
      shipping_manual_ht, shipping_auto_ht, shipping_details, is_international, vat_regime, vat_rate, customer_vat_number,
      vat_legal_mention, operation_category, created_at)
    values (r.user_id, d.num, d.id::text, coalesce(d.prospect_id, r.prospect_id), d.contact, d.prod_name, d.prod_id, d.qty, d.ttc, d.ht, d.tva,
      -- Reprise : payé avant novembre, la commande est livrée. Ensuite : confirmée, à suivre.
      case when r.date < date '2026-11-01' then 'Livré' else 'Confirmé' end,
      d.client_name, d.company, d.contact_name, d.email, d.tel, d.billing_address, d.shipping_address, d.delivery_dept, d.validity, d.line_items,
      d.subtotal_brut_ht, d.subtotal_ht, d.global_discount_pct, d.global_discount_amount_ht, d.shipping_ht, d.shipping_mode,
      d.shipping_manual_ht, d.shipping_auto_ht, d.shipping_details, d.is_international, d.vat_regime, d.vat_rate, d.customer_vat_number,
      d.vat_legal_mention, d.operation_category, least(now(), r.date + interval '12 hours'))
    returning id into v_order;
  end if;

  insert into public.payments (user_id, order_id, montant, mode, date_paiement, statut, bank_receipt_id)
  values (r.user_id, v_order, r.amount, 'Virement', r.date, 'Reçu', r.id)
  on conflict do nothing;

  if d.statut = 'Envoyé' then update public.documents set statut = 'Accepté' where id = d.id; end if;
  return v_order;
end $$;
revoke all on function public.crm_receipt_order(bigint) from public, anon, authenticated;

create or replace function public.crm_receipt_order_trg() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  if new.status = 'rapproche' then
    begin
      perform public.crm_receipt_order(new.id);
    exception when others then
      raise warning 'crm_receipt_order : %', sqlerrm;
    end;
  end if;
  return null;
end $$;
drop trigger if exists crm_receipt_order on public.bank_receipts;
create trigger crm_receipt_order after insert or update of status, applied, document_num, prospect_id on public.bank_receipts
  for each row execute function public.crm_receipt_order_trg();

-- Commandes d'avant le CRM (devis faits ailleurs) : la commande est créée depuis le virement et la fiche.
create or replace function public.crm_receipt_order_hors_crm(p_id bigint, p_ref text, p_total numeric, p_statut text) returns uuid
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  r public.bank_receipts%rowtype;
  p public.prospects%rowtype;
  v_order uuid;
begin
  select * into r from public.bank_receipts where id = p_id and status = 'rapproche';
  if not found or exists (select 1 from public.payments where bank_receipt_id = p_id) then return null; end if;
  select * into p from public.prospects where id = r.prospect_id;
  select o.id into v_order from public.orders o where o.user_id = r.user_id and o.quote_num = p_ref limit 1;
  if v_order is null then
    perform set_config('crm.actor', 'Reprise des commandes (banque)', true);
    insert into public.orders (user_id, quote_num, prospect_id, contact, client_name, company, email, tel, delivery_dept,
      prod_name, total_ttc, statut, created_at)
    values (r.user_id, p_ref, r.prospect_id, p.name, coalesce(p.raison_sociale, p.name), coalesce(p.raison_sociale, p.name), p.email, p.tel, p.dept,
      'Commande d’avant le CRM (réf. ' || p_ref || ')', p_total, p_statut, r.date + interval '12 hours')
    returning id into v_order;
  end if;
  insert into public.payments (user_id, order_id, montant, mode, date_paiement, statut, bank_receipt_id)
  values (r.user_id, v_order, r.amount, 'Virement', r.date, 'Reçu', r.id)
  on conflict do nothing;
  return v_order;
end $$;
revoke all on function public.crm_receipt_order_hors_crm(bigint, text, numeric, text) from public, anon, authenticated;
