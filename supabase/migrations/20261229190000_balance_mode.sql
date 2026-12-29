-- säckli — la règle de répartition du commun devient une donnée du budget
--
-- Jusqu'ici seules les parts étaient écrites : la règle choisie servait à les
-- calculer une fois, puis se périmait au premier montant modifié. Elle est
-- maintenant retenue, et l'app en déduit les parts à chaque lecture.
--
-- null = répartition libre, celle de tous les budgets existants : cette
-- migration ne change donc le résultat d'aucun d'entre eux.

alter table public.budgets
  add column balance_mode text
  constraint budgets_balance_mode_known check (balance_mode in ('common', 'total', 'income'));

-- Fixe la répartition des dépenses communes : une règle, ou des parts libres.
--
-- Sous une règle, aucune part n'est stockée pour ces lignes — elles se
-- déduisent des montants, et une copie en base ne pourrait que se périmer. En
-- libre, `weights` ({ membre: poids }) s'écrit sur chaque ligne commune ;
-- null laisse le défaut implicite, parts égales.
--
-- Une fonction plutôt que des requêtes : la règle et les parts doivent changer
-- ensemble, sinon un échec entre les deux laisserait le budget sans l'une ni
-- les autres. `security definer` parce que tout membre peut régler la
-- répartition, alors que la policy de `budgets` réserve l'update au
-- propriétaire — d'où la vérification d'accès explicite.
create or replace function public.set_common_split(target uuid, mode text, weights jsonb default null)
returns void language plpgsql security definer set search_path = public as $fn$
begin
  if not public.is_budget_member(target) then
    raise exception 'Budget introuvable.';
  end if;

  if exists (
    select 1 from jsonb_object_keys(coalesce(weights, '{}'::jsonb)) as k(member)
    where not exists (
      select 1 from public.budget_members m where m.budget_id = target and m.id::text = k.member
    )
  ) then
    raise exception 'La répartition vise un membre absent de ce budget.';
  end if;

  update public.budgets set balance_mode = mode where id = target;

  -- Table rase : une ligne réglée à la main doit suivre, elle aussi.
  delete from public.transaction_splits s
  using public.transactions t
  where t.id = s.transaction_id
    and t.budget_id = target and t.kind = 'expense' and t.member_id is null;

  if mode is null and weights is not null then
    insert into public.transaction_splits (transaction_id, member_id, weight)
    select t.id, m.id, (weights ->> m.id::text)::smallint
    from public.transactions t
    join public.budget_members m on m.budget_id = t.budget_id
    where t.budget_id = target and t.kind = 'expense' and t.member_id is null
      and weights ? m.id::text;
  end if;
end;
$fn$;

revoke execute on function public.set_common_split(uuid, text, jsonb) from public, anon;
grant execute on function public.set_common_split(uuid, text, jsonb) to authenticated;

-- La copie et l'import emportent la règle : sans elle, et sans parts stockées,
-- ils retomberaient à parts égales en silence. Fonctions reprises telles
-- quelles de leurs migrations, à la colonne `balance_mode` près.

create or replace function public.duplicate_budget(source_id uuid, new_name text default null)
returns uuid language plpgsql security definer set search_path = public as $fn$
declare
  v_user uuid := auth.uid();
  v_new  uuid;
begin
  if v_user is null then
    raise exception 'Il faut être connecté pour dupliquer un budget.';
  end if;

  -- security definer : la vérification d'accès ne se fait plus toute seule.
  -- Membre, pas propriétaire : on peut dupliquer un budget qu'on partage.
  if not public.is_budget_member(source_id) then
    raise exception 'Budget introuvable.';
  end if;

  insert into public.budgets (name, owner_id, balance_mode)
  select coalesce(nullif(btrim(new_name), ''), b.name || ' (copie)'), v_user, b.balance_mode
  from public.budgets b
  where b.id = source_id
  returning id into v_new;

  -- Les triggers ont semé un membre #1 et le jeu de catégories par défaut.
  -- La copie remplace l'un et l'autre : on repart de la source, pas du défaut.
  delete from public.budget_members where budget_id = v_new;
  delete from public.budget_categories where budget_id = v_new;

  create temp table member_map on commit drop as
  select m.id as old, gen_random_uuid() as new
  from public.budget_members m where m.budget_id = source_id;

  create temp table category_map on commit drop as
  select c.id as old, gen_random_uuid() as new
  from public.budget_categories c where c.budget_id = source_id;

  create temp table transaction_map on commit drop as
  select t.id as old, gen_random_uuid() as new
  from public.transactions t where t.budget_id = source_id;

  -- `user_id` suit : la copie est le même foyer, et sans lui les membres déjà
  -- rattachés perdraient l'accès à un budget qu'ils partageaient.
  insert into public.budget_members (id, budget_id, user_id, invite_email, display_name, position)
  select map.new, v_new, m.user_id, m.invite_email, m.display_name, m.position
  from public.budget_members m
  join member_map map on map.old = m.id
  where m.budget_id = source_id;

  -- Racines d'abord : `budget_categories_validate_parent` exige que le parent
  -- existe déjà, et qu'il appartienne au même budget.
  insert into public.budget_categories (id, budget_id, parent_id, name, color, position)
  select map.new, v_new, null, c.name, c.color, c.position
  from public.budget_categories c
  join category_map map on map.old = c.id
  where c.budget_id = source_id and c.parent_id is null;

  insert into public.budget_categories (id, budget_id, parent_id, name, color, position)
  select map.new, v_new, parent.new, c.name, c.color, c.position
  from public.budget_categories c
  join category_map map on map.old = c.id
  join category_map parent on parent.old = c.parent_id
  where c.budget_id = source_id and c.parent_id is not null;

  insert into public.transactions (
    id, budget_id, name, kind, amount, category_id, frequency, member_id, account, position
  )
  select map.new, v_new, t.name, t.kind, t.amount, cat.new, t.frequency, mem.new, t.account, t.position
  from public.transactions t
  join transaction_map map on map.old = t.id
  left join category_map cat on cat.old = t.category_id
  left join member_map mem on mem.old = t.member_id
  where t.budget_id = source_id;

  -- Les répartitions explicites sont la seule chose qu'on ne peut pas
  -- reconstituer : les oublier changerait silencieusement qui paie quoi.
  insert into public.transaction_splits (transaction_id, member_id, weight)
  select tm.new, mm.new, s.weight
  from public.transaction_splits s
  join transaction_map tm on tm.old = s.transaction_id
  join member_map mm on mm.old = s.member_id;

  return v_new;
end;
$fn$;

create or replace function public.import_budget(payload jsonb, new_name text default null)
returns uuid language plpgsql security invoker set search_path = public as $fn$
declare
  v_user uuid := auth.uid();
  v_new  uuid;
  v_me   text;
begin
  if v_user is null then
    raise exception 'Il faut être connecté pour importer un budget.';
  end if;
  if payload ->> 'format' is distinct from 'saeckli-budget' or payload -> 'version' <> '1'::jsonb then
    raise exception 'Fichier d''export non reconnu.';
  end if;

  create temp table import_members on commit drop as
  select m.ref, gen_random_uuid() as id, m.display_name, m.invite_email, m.position, coalesce(m.me, false) as me
  from jsonb_to_recordset(payload -> 'members')
    as m(ref text, display_name text, invite_email text, position smallint, me boolean);

  create temp table import_categories on commit drop as
  select c.ref, gen_random_uuid() as id, c.parent, c.name, c.color, c.position
  from jsonb_to_recordset(payload -> 'categories')
    as c(ref text, parent text, name text, color text, position smallint);

  create temp table import_transactions on commit drop as
  select gen_random_uuid() as id, t.*
  from jsonb_to_recordset(payload -> 'transactions')
    as t(name text, kind text, amount numeric, category text, frequency text,
         member text, account text, position integer, splits jsonb);

  create temp table import_splits on commit drop as
  select t.id as transaction_id, s.member, s.weight
  from import_transactions t
  cross join lateral jsonb_to_recordset(coalesce(t.splits, '[]'::jsonb)) as s(member text, weight smallint);

  -- Une jointure perdrait en silence une ligne à la référence pendante : la
  -- catégorie ou le payeur changerait sans que personne le voie.
  if exists (select 1 from import_categories c
             where c.parent is not null and not exists (select 1 from import_categories p where p.ref = c.parent))
     or exists (select 1 from import_transactions t
                where t.category is not null and not exists (select 1 from import_categories c where c.ref = t.category))
     or exists (select 1 from import_transactions t
                where t.member is not null and not exists (select 1 from import_members m where m.ref = t.member))
     or exists (select 1 from import_splits s
                where not exists (select 1 from import_members m where m.ref = s.member))
  then
    raise exception 'Le fichier fait référence à une catégorie ou un membre qu''il ne contient pas.';
  end if;

  -- Qui importe prend la place de qui a exporté ; à défaut, celle du premier
  -- membre. Sans cela, il créerait un budget dont il ne serait pas membre.
  select ref into v_me from import_members order by me desc, position, ref limit 1;
  if v_me is null then
    raise exception 'Le budget doit compter au moins un membre.';
  end if;

  insert into public.budgets (name, owner_id, balance_mode)
  values (
    coalesce(nullif(btrim(new_name), ''), nullif(btrim(payload #>> '{budget,name}'), ''), 'Budget importé'),
    v_user,
    -- Absente des fichiers d'avant la règle : null, donc répartition libre.
    payload #>> '{budget,balance_mode}'
  )
  returning id into v_new;

  -- Les triggers ont semé un membre #1 et le jeu de catégories par défaut ;
  -- l'import les remplace par ceux du fichier. Catégories d'abord : leur policy
  -- exige d'être membre, ce qu'on cesse d'être un instant en vidant les membres.
  delete from public.budget_categories where budget_id = v_new;
  delete from public.budget_members where budget_id = v_new;

  -- Aucun `user_id` ne voyage : les autres membres repartent sur leur email,
  -- et claim_memberships() les rattachera à leur prochaine connexion.
  insert into public.budget_members (id, budget_id, user_id, invite_email, display_name, position)
  select m.id, v_new, case when m.ref = v_me then v_user end, m.invite_email, m.display_name, m.position
  from import_members m;

  -- Racines d'abord : `budget_categories_validate_parent` exige que le parent
  -- existe déjà.
  insert into public.budget_categories (id, budget_id, parent_id, name, color, position)
  select c.id, v_new, null, c.name, c.color, coalesce(c.position, 0)
  from import_categories c
  where c.parent is null;

  insert into public.budget_categories (id, budget_id, parent_id, name, color, position)
  select c.id, v_new, p.id, c.name, c.color, coalesce(c.position, 0)
  from import_categories c
  join import_categories p on p.ref = c.parent;

  insert into public.transactions (
    id, budget_id, name, kind, amount, category_id, frequency, member_id, account, position
  )
  select t.id, v_new, coalesce(t.name, ''), t.kind, t.amount, c.id, t.frequency, m.id,
         nullif(btrim(t.account), ''), coalesce(t.position, 0)
  from import_transactions t
  left join import_categories c on c.ref = t.category
  left join import_members m on m.ref = t.member;

  insert into public.transaction_splits (transaction_id, member_id, weight)
  select s.transaction_id, m.id, s.weight
  from import_splits s
  join import_members m on m.ref = s.member;

  return v_new;
end;
$fn$;
