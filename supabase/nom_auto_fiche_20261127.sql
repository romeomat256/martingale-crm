-- Fiches sans nom ou nommées par une adresse e-mail (demandes du site) : la base leur donne un nom lisible.
-- Ordre : site de l'entreprise (larosedurocher.com -> « La Rose du Rocher »), raison sociale, contact,
-- puis début de l'adresse (chezsimone.bormes -> « Chez Simone Bormes »). Un nom tapé à la main n'est jamais touché.

create or replace function public.crm_name_looks_auto(p_name text)
returns boolean language sql immutable set search_path = pg_catalog, public as $$
  select coalesce(btrim(p_name), '') = '' or btrim(p_name) ~* '^[^@\s]+@[^@\s]+\.[a-z]{2,}$'
$$;

-- Mots courts (pin, port) pénalisés pour ne pas couper « pinardise ».
-- Découpe « larosedurocher » en mots connus : « la rose du rocher » (programmation dynamique, mots inconnus gardés en un bloc).
create or replace function public.crm_split_words(p text)
returns text language plpgsql immutable set search_path = pg_catalog, public as $$
declare
  dict constant text[] := array['la','le','les','du','de','des','au','aux','chez','maison','maisons','hotel','hotels','cafe','cafes','bistrot','bistro',
    'brasserie','restaurant','restaurants','resto','bar','bars','table','tables','comptoir','cave','caves','cuisine','auberge','villa','villas','domaine',
    'chateau','clos','rose','roses','rocher','rochers','port','plage','plages','mer','sable','sables','soleil','petit','petite','petits','grand','grande',
    'bon','bonne','beau','belle','vieux','vieille','jardin','jardins','terrasse','terrasses','place','quai','pont','moulin','ferme','cour','parc','bois',
    'lac','ile','golf','club','house','food','wine','vin','vins','pain','epicerie','marche','saint','sainte','paris','nice','cannes','lyon','marseille',
    'biarritz','bordeaux','anglet','bayonne','chic','bleu','bleue','blanc','blanche','rouge','vert','verte','noir','noire','lune','etoile','coin','cote',
    'baie','ocean','palace','residence','cantine','guinguette','boulangerie','patisserie','glacier','salon','atelier','studio','casa','bella','dolce',
    'vita','pizza','pizzeria','trattoria','osteria','taverne','pub','cocktail','cocktails','lounge','rooftop','beach','garden','kitchen','grill','cantina',
    'olive','olivier','oliviers','pins','pin','dune','dunes','vigne','vignes','fleur','fleurs','perle','perles','sud','nord','ouest','marine','phare',
    'vague','vagues','mouette','galets','creperie','crepe','fromagerie','bouchon','bouillon','gare','ville','village','tour','tours','palais','manoir'];
  n int := length(p); cost numeric[]; prv int[]; i int; j int; w text; c numeric; v_out text := ''; k int;
begin
  if n = 0 or n > 40 then return p; end if;
  cost := array_fill(1e9::numeric, array[n+1]); prv := array_fill(0, array[n+1]);
  cost[1] := 0;                                   -- cost[i+1] : coût du préfixe de longueur i
  for i in 1..n loop
    for j in 0..i-1 loop
      w := substr(p, j+1, i-j);
      c := cost[j+1] + case when w in ('la','le','les','du','de','des','au','aux','chez') then 1 when length(w) >= 5 and w = any(dict) then 1 when length(w) >= 3 and w = any(dict) then 2.5 else 3 + 0.5*length(w) end;
      if c < cost[i+1] then cost[i+1] := c; prv[i+1] := j; end if;
    end loop;
  end loop;
  k := n;
  while k > 0 loop
    v_out := substr(p, prv[k+1]+1, k-prv[k+1]) || case when v_out = '' then '' else ' '||v_out end;
    k := prv[k+1];
  end loop;
  return v_out;
end $$;

-- Majuscules à la française : « La Rose du Rocher »
create or replace function public.crm_title_fr(p text)
returns text language sql immutable set search_path = pg_catalog, public as $$
  select string_agg(case when ord > 1 and lower(w) in ('la','le','les','du','de','des','au','aux','et','sur','en') then lower(w)
                         else upper(left(w,1)) || lower(substr(w,2)) end, ' ' order by ord)
  from regexp_split_to_table(btrim(regexp_replace(p, '\s+', ' ', 'g')), ' ') with ordinality as t(w, ord)
  where w <> ''
$$;

create or replace function public.crm_prospect_auto_name(p_email text, p_contact text, p_raison text)
returns text language plpgsql immutable set search_path = pg_catalog, public as $$
declare
  em text := lower(btrim(coalesce(p_email, '')));
  v_local text := split_part(em, '@', 1);
  dom text := split_part(split_part(em, '@', 2), '.', 1);
  generic constant text[] := array['gmail','googlemail','hotmail','outlook','live','msn','yahoo','ymail','icloud','me','mac','orange','wanadoo','free',
    'sfr','neuf','bbox','laposte','aol','gmx','protonmail','proton','numericable','voila','aliceadsl','libertysurf','tiscali','noos','club-internet','cegetel','sunrise','bluewin','skynet','web','mail'];
  contact text := btrim(coalesce(p_contact, ''));
  v_last text := lower(translate(regexp_replace(contact, '^.*\s', ''), 'éèêëàâäîïôöûüùç', 'eeeeaaaiioouuuc'));
  raison text := btrim(regexp_replace(coalesce(p_raison, ''), '^(sarl|sas|sasu|eurl|sa|snc|sci|ei|selarl|scop)\s+|\s+(sarl|sas|sasu|eurl|sa|snc|sci)$', '', 'i'));
  parts text;
begin
  -- 1. Adresse d'entreprise : le nom du site, sauf s'il n'est que le nom de famille du contact
  if dom <> '' and not (dom = any(generic)) and dom !~ '^\d+$' and not (v_last <> '' and replace(dom,'-','') = replace(v_last,'-','')) then
    return public.crm_title_fr(array_to_string(array(select public.crm_split_words(x) from regexp_split_to_table(dom, '[-_]+') x where x <> ''), ' '));
  end if;
  -- 2. Raison sociale, sans la forme juridique
  if raison <> '' then return public.crm_title_fr(raison); end if;
  -- 3. Contact
  if contact <> '' and contact !~ '@' then return contact; end if;
  -- 4. Début de l'adresse, sans les chiffres
  parts := array_to_string(array(select public.crm_split_words(x) from regexp_split_to_table(regexp_replace(v_local, '\d+', '', 'g'), '[._+-]+') x where x <> ''), ' ');
  if btrim(parts) <> '' then return public.crm_title_fr(parts); end if;
  return null;
end $$;

create or replace function public.crm_prospect_name_trg()
returns trigger language plpgsql set search_path = pg_catalog, public as $$
declare v text;
begin
  if public.crm_name_looks_auto(new.name) then
    v := public.crm_prospect_auto_name(coalesce(nullif(new.email, ''), case when new.name like '%@%' then new.name end), new.contact, new.raison_sociale);
    if coalesce(v, '') <> '' then new.name := v; end if;
  end if;
  return new;
end $$;

drop trigger if exists crm_prospect_name on public.prospects;
create trigger crm_prospect_name before insert or update of name, email, contact, raison_sociale on public.prospects
  for each row execute function public.crm_prospect_name_trg();

-- Reprise : les fiches déjà nommées par une adresse
select set_config('crm.actor', 'Nom automatique', true);
update public.prospects set name = name where public.crm_name_looks_auto(name);

-- 08/12 : dictionnaire enrichi (fourchette, ducs, comte, assiette, terroir…), appliqué en base par remplacement
-- de la fin de la liste dans crm_split_words. « lafourchettedesducs » donne « La Fourchette des Ducs ».
