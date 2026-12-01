-- COLRIFAS · finalizar sorteos, cierre automático y estadísticas de clientes.
-- Ejecutar después de 0001 y 0002. Se puede correr más de una vez.
--
-- Qué agrega:
--  * Cada pago queda registrado con su fecha (tabla payments): sin eso no se puede medir la puntualidad.
--  * Un sorteo puede cerrarse solo a una hora (closes_at) y terminar "finalizado" con su resultado,
--    sus ganadores y una foto del tablero final (quién tenía cada número) para no perder el historial.
--  * Funciones de estadísticas por cliente en un rango de fechas.

-- ───────────────────────── 1) Sorteos: cierre automático y finalización ─────────────────────────
alter table public.draws add column if not exists closes_at timestamptz;
alter table public.draws add column if not exists finished_at timestamptz;
alter table public.draws add column if not exists final_board jsonb;
alter table public.draws drop constraint if exists draws_status_check;
alter table public.draws add constraint draws_status_check check (status in ('draft', 'open', 'closed', 'finished'));

-- ───────────────────────── 2) Un mismo celular es un mismo cliente ─────────────────────────
-- 300 123 4567, +57 300 123 4567 y 573001234567 son la misma persona. (Los @usuario no cambian.)
create or replace function public.contact_canonical(v text) returns text
language sql immutable set search_path = public as $$
  select case
    when btrim(coalesce(v, '')) = '' then ''
    when left(btrim(v), 1) = '@' then '@' || lower(btrim(substr(btrim(v), 2)))
    when char_length(regexp_replace(v, '\D', '', 'g')) = 12 and regexp_replace(v, '\D', '', 'g') like '57%'
      then substr(regexp_replace(v, '\D', '', 'g'), 3)
    else regexp_replace(v, '\D', '', 'g')
  end
$$;
update public.reservations set contact_key = public.contact_canonical(contact)
 where contact_key is distinct from public.contact_canonical(contact);

-- ───────────────────────── 3) Cada reserva recuerda sus números originales ─────────────────────────
alter table public.reservations add column if not exists numbers int[] not null default '{}';
update public.reservations r
   set numbers = a.numbers
  from (select distinct on (reservation_id) reservation_id, numbers
          from public.audit_log
         where action in ('reservar', 'asignar') and reservation_id is not null and numbers is not null
         order by reservation_id, at) a
 where a.reservation_id = r.id and cardinality(r.numbers) = 0;

-- ───────────────────────── 4) Pagos con fecha ─────────────────────────
create table if not exists public.payments (
  id bigint generated always as identity primary key,
  draw_id uuid not null references public.draws (id) on delete restrict,
  reservation_id uuid not null references public.reservations (id) on delete restrict,
  number smallint not null check (number between 0 and 99),
  amount integer not null check (amount > 0),
  paid_at timestamptz not null default now(),
  actor text not null,
  -- Si el equipo libera un número que ya tenía pagos, esos pagos se anulan (quedan en el historial, pero no suman).
  voided_at timestamptz
);
create index if not exists payments_draw on public.payments (draw_id);
create index if not exists payments_reservation on public.payments (reservation_id);

-- Lo que ya estaba pagado antes de esta migración: se registra con la última fecha conocida (aproximada).
insert into public.payments (draw_id, reservation_id, number, amount, paid_at, actor)
select rn.draw_id, rn.reservation_id, rn.number, rn.paid_amount, rn.updated_at, 'migración'
  from public.raffle_numbers rn
 where rn.paid_amount > 0 and rn.reservation_id is not null
   and not exists (select 1 from public.payments limit 1);

-- ───────────────────────── 5) Ganadores de cada sorteo ─────────────────────────
create table if not exists public.draw_winners (
  id bigint generated always as identity primary key,
  draw_id uuid not null references public.draws (id) on delete restrict,
  prize_key text not null check (prize_key in ('last2', 'first2', 'middle2')),
  number smallint not null check (number between 0 and 99),
  prize text not null,
  reservation_id uuid references public.reservations (id) on delete restrict,
  customer_name text,
  contact text,
  country_code text,
  contact_key text,
  -- paid: lo tenía pagado · reserved: lo tenía reservado sin completar el pago · free: nadie lo tenía
  holder_status text not null check (holder_status in ('paid', 'reserved', 'free')),
  unique (draw_id, prize_key)
);
create index if not exists draw_winners_key on public.draw_winners (contact_key);

-- ───────────────────────── 6) Funciones existentes, ahora con pagos y cierre automático ─────────────────────────

-- Además de liberar lo vencido, cierra la venta de los sorteos que ya pasaron su hora de cierre.
create or replace function public.release_expired(p_draw uuid default null) returns integer
language plpgsql set search_path = public as $$
declare n integer;
begin
  update draws set status = 'closed' where status = 'open' and closes_at is not null and closes_at <= now();
  with old as (
    select rn.draw_id, rn.number, rn.status, rn.reservation_id
      from raffle_numbers rn
     where rn.status in ('held', 'reserved') and rn.expires_at <= now() and rn.paid_amount = 0
       and (p_draw is null or rn.draw_id = p_draw)
     order by rn.draw_id, rn.number
       for update
  ), upd as (
    update raffle_numbers t
       set status = 'available', hold_token = null, reservation_id = null, expires_at = null, updated_at = now()
      from old
     where t.draw_id = old.draw_id and t.number = old.number
    returning old.status as was, old.reservation_id as res, t.draw_id, t.number
  ), logged as (
    insert into audit_log (actor, action, draw_id, numbers, reservation_id)
    select 'sistema', 'reserva_expirada', u.draw_id, array_agg(u.number::int order by u.number), u.res
      from upd u where u.was = 'reserved' group by u.draw_id, u.res
    returning 1
  )
  select count(*) into n from upd;
  return n;
end $$;

create or replace function public.hold_numbers(p_draw uuid, p_numbers int[], p_token text) returns int[]
language plpgsql set search_path = public as $$
declare d draws; nums int[]; held int[];
begin
  if p_token is null or char_length(p_token) < 16 then raise exception 'bad_token'; end if;
  select * into d from draws where id = p_draw;
  if not found or d.status <> 'open' or (d.closes_at is not null and d.closes_at <= now()) then raise exception 'draw_closed'; end if;
  nums := clean_numbers(p_numbers);
  if cardinality(nums) > d.max_numbers_per_reservation then raise exception 'too_many'; end if;

  perform release_expired(p_draw);
  perform 1 from raffle_numbers rn
   where rn.draw_id = p_draw and (rn.number = any (nums) or rn.hold_token = p_token) order by rn.number for update;

  update raffle_numbers rn
     set status = 'available', hold_token = null, expires_at = null, updated_at = now()
   where rn.draw_id = p_draw and rn.status = 'held' and rn.hold_token = p_token and rn.number <> all (nums);

  with c as (
    update raffle_numbers rn
       set status = 'held', hold_token = p_token, expires_at = now() + make_interval(mins => d.hold_minutes), updated_at = now()
     where rn.draw_id = p_draw and rn.number = any (nums)
       and (rn.status = 'available' or (rn.status = 'held' and rn.hold_token = p_token))
    returning rn.number
  )
  select coalesce(array_agg(c.number::int order by c.number), '{}') into held from c;
  return held;
end $$;

create or replace function public.reserve_numbers(
  p_draw uuid, p_token text, p_numbers int[], p_name text, p_contact text, p_country text default '57'
) returns jsonb
language plpgsql set search_path = public as $$
declare
  d draws; nums int[]; nm text := btrim(coalesce(p_name, '')); err text;
  ct text; ck text; pending int; held_count int; res_id uuid; cd text; exp timestamptz;
begin
  if p_token is null or char_length(p_token) < 16 then raise exception 'bad_token'; end if;
  select * into d from draws where id = p_draw;
  if not found or d.status <> 'open' or (d.closes_at is not null and d.closes_at <= now()) then raise exception 'draw_closed'; end if;
  if char_length(nm) < 2 or char_length(nm) > 80 then raise exception 'invalid_name'; end if;
  err := contact_error(p_contact);
  if err is not null then raise exception 'invalid_contact' using detail = err; end if;
  if p_country is null or p_country !~ '^\d{1,4}$' then raise exception 'invalid_country'; end if;
  nums := clean_numbers(p_numbers);
  if cardinality(nums) = 0 or cardinality(nums) > d.max_numbers_per_reservation then raise exception 'bad_selection'; end if;

  perform release_expired(p_draw);
  perform 1 from raffle_numbers rn where rn.draw_id = p_draw and rn.number = any (nums) order by rn.number for update;
  select count(*) into held_count from raffle_numbers rn
   where rn.draw_id = p_draw and rn.number = any (nums) and rn.status = 'held' and rn.hold_token = p_token;
  if held_count <> cardinality(nums) then raise exception 'hold_lost'; end if;

  ct := contact_normalize(p_contact);
  ck := contact_canonical(ct);
  select count(*) into pending from raffle_numbers rn join reservations r on r.id = rn.reservation_id
   where rn.draw_id = p_draw and rn.status = 'reserved' and r.contact_key = ck;
  if pending + cardinality(nums) > d.max_unpaid_per_contact then raise exception 'too_many_pending'; end if;

  cd := new_reservation_code();
  exp := now() + make_interval(hours => d.reservation_hours);
  insert into reservations (code, draw_id, customer_name, contact, contact_key, country_code, source, numbers)
  values (cd, p_draw, nm, ct, ck, p_country, 'web', nums) returning id into res_id;

  update raffle_numbers rn
     set status = 'reserved', reservation_id = res_id, hold_token = null, expires_at = exp, updated_at = now()
   where rn.draw_id = p_draw and rn.number = any (nums);

  insert into audit_log (actor, action, draw_id, numbers, reservation_id) values ('web', 'reservar', p_draw, nums, res_id);
  return jsonb_build_object('id', res_id, 'code', cd, 'numbers', to_jsonb(nums),
                            'total', cardinality(nums) * d.price_per_number, 'expires_at', exp);
end $$;

create or replace function public.admin_assign(
  p_draw uuid, p_numbers int[], p_name text, p_contact text, p_country text, p_paid boolean, p_actor text
) returns jsonb
language plpgsql set search_path = public as $$
declare
  d draws; nums int[]; nm text := btrim(coalesce(p_name, '')); err text;
  ct text; ck text; ok_count int; res_id uuid; cd text; exp timestamptz;
begin
  select * into d from draws where id = p_draw;
  if not found then raise exception 'draw_not_found'; end if;
  if char_length(nm) < 1 or char_length(nm) > 80 then raise exception 'invalid_name'; end if;
  err := contact_error(p_contact);
  if err is not null then raise exception 'invalid_contact' using detail = err; end if;
  if p_country is null or p_country !~ '^\d{1,4}$' then raise exception 'invalid_country'; end if;
  nums := clean_numbers(p_numbers);
  if cardinality(nums) = 0 then raise exception 'bad_selection'; end if;

  perform release_expired(p_draw);
  perform 1 from raffle_numbers rn where rn.draw_id = p_draw and rn.number = any (nums) order by rn.number for update;
  select count(*) into ok_count from raffle_numbers rn
   where rn.draw_id = p_draw and rn.number = any (nums) and rn.status = 'available';
  if ok_count <> cardinality(nums) then raise exception 'not_available'; end if;

  ct := contact_normalize(p_contact);
  ck := contact_canonical(ct);
  cd := new_reservation_code();
  insert into reservations (code, draw_id, customer_name, contact, contact_key, country_code, source, numbers)
  values (cd, p_draw, nm, ct, ck, p_country, 'admin', nums) returning id into res_id;

  exp := case when p_paid then null else now() + make_interval(hours => d.reservation_hours) end;
  update raffle_numbers rn
     set status = case when p_paid then 'paid' else 'reserved' end,
         reservation_id = res_id, hold_token = null, expires_at = exp,
         paid_amount = case when p_paid then d.price_per_number else 0 end, updated_at = now()
   where rn.draw_id = p_draw and rn.number = any (nums);

  if p_paid then
    insert into payments (draw_id, reservation_id, number, amount, actor)
    select p_draw, res_id, x, d.price_per_number, coalesce(p_actor, 'admin') from unnest(nums) x;
  end if;

  insert into audit_log (actor, action, draw_id, numbers, reservation_id, detail)
  values (coalesce(p_actor, 'admin'), 'asignar', p_draw, nums, res_id, jsonb_build_object('paid', p_paid));
  return jsonb_build_object('id', res_id, 'code', cd, 'numbers', to_jsonb(nums));
end $$;

create or replace function public.admin_mark_paid(p_draw uuid, p_numbers int[], p_actor text) returns void
language plpgsql set search_path = public as $$
declare d draws; nums int[]; ok_count int;
begin
  select * into d from draws where id = p_draw;
  if not found then raise exception 'draw_not_found'; end if;
  nums := clean_numbers(p_numbers);
  if cardinality(nums) = 0 then raise exception 'bad_selection'; end if;
  perform release_expired(p_draw);
  perform 1 from raffle_numbers rn where rn.draw_id = p_draw and rn.number = any (nums) order by rn.number for update;
  select count(*) into ok_count from raffle_numbers rn
   where rn.draw_id = p_draw and rn.number = any (nums) and rn.status in ('reserved', 'paid');
  if ok_count <> cardinality(nums) then raise exception 'not_reserved'; end if;

  -- Lo que faltaba de cada número se registra como un pago con su fecha.
  insert into payments (draw_id, reservation_id, number, amount, actor)
  select p_draw, rn.reservation_id, rn.number, d.price_per_number - rn.paid_amount, coalesce(p_actor, 'admin')
    from raffle_numbers rn
   where rn.draw_id = p_draw and rn.number = any (nums) and rn.paid_amount < d.price_per_number and rn.reservation_id is not null;

  update raffle_numbers rn
     set status = 'paid', paid_amount = d.price_per_number, expires_at = null, updated_at = now()
   where rn.draw_id = p_draw and rn.number = any (nums);
  insert into audit_log (actor, action, draw_id, numbers) values (coalesce(p_actor, 'admin'), 'pagar', p_draw, nums);
end $$;

create or replace function public.admin_add_payment(p_draw uuid, p_number int, p_amount int, p_actor text) returns jsonb
language plpgsql set search_path = public as $$
declare d draws; r raffle_numbers; paid int;
begin
  if p_amount is null or p_amount <= 0 then raise exception 'bad_amount'; end if;
  select * into d from draws where id = p_draw;
  if not found then raise exception 'draw_not_found'; end if;
  if p_number is null or p_number < 0 or p_number > 99 then raise exception 'bad_number'; end if;
  perform release_expired(p_draw);
  select * into r from raffle_numbers rn where rn.draw_id = p_draw and rn.number = p_number for update;
  if r.status not in ('reserved', 'paid') then raise exception 'not_reserved'; end if;

  paid := least(d.price_per_number, r.paid_amount + p_amount);
  if paid > r.paid_amount and r.reservation_id is not null then
    insert into payments (draw_id, reservation_id, number, amount, actor)
    values (p_draw, r.reservation_id, p_number, paid - r.paid_amount, coalesce(p_actor, 'admin'));
  end if;
  update raffle_numbers rn
     set paid_amount = paid, status = case when paid >= d.price_per_number then 'paid' else 'reserved' end,
         expires_at = null, updated_at = now()
   where rn.draw_id = p_draw and rn.number = p_number;
  insert into audit_log (actor, action, draw_id, numbers, reservation_id, detail)
  values (coalesce(p_actor, 'admin'), 'abono', p_draw, array[p_number], r.reservation_id,
          jsonb_build_object('amount', p_amount, 'total_paid', paid));
  return jsonb_build_object('paid_amount', paid, 'status', case when paid >= d.price_per_number then 'paid' else 'reserved' end);
end $$;

create or replace function public.admin_release(p_draw uuid, p_numbers int[], p_actor text, p_force boolean default false) returns void
language plpgsql set search_path = public as $$
declare nums int[]; paid_total bigint;
begin
  if not exists (select 1 from draws where id = p_draw) then raise exception 'draw_not_found'; end if;
  nums := clean_numbers(p_numbers);
  if cardinality(nums) = 0 then raise exception 'bad_selection'; end if;
  perform release_expired(p_draw);
  perform 1 from raffle_numbers rn where rn.draw_id = p_draw and rn.number = any (nums) order by rn.number for update;
  select coalesce(sum(rn.paid_amount), 0) into paid_total from raffle_numbers rn
   where rn.draw_id = p_draw and rn.number = any (nums);
  if paid_total > 0 and not coalesce(p_force, false) then raise exception 'has_payments'; end if;

  -- Los pagos de esos números se anulan: dejan de contar en las estadísticas, pero siguen en el historial.
  update payments set voided_at = now() where draw_id = p_draw and number = any (nums) and voided_at is null;

  update raffle_numbers rn
     set status = 'available', hold_token = null, reservation_id = null, paid_amount = 0, expires_at = null, updated_at = now()
   where rn.draw_id = p_draw and rn.number = any (nums) and rn.status <> 'available';
  insert into audit_log (actor, action, draw_id, numbers, detail)
  values (coalesce(p_actor, 'admin'), 'liberar', p_draw, nums, jsonb_build_object('paid_amount_lost', paid_total));
end $$;

-- ───────────────────────── 7) Finalizar un sorteo ─────────────────────────
-- Registra el resultado de la lotería (4 cifras), calcula los tres números ganadores y congela quién tenía cada uno.
-- Puede ejecutarse otra vez para corregir un resultado mal escrito: los ganadores se recalculan sobre el tablero
-- congelado, así que corregir no depende de que las reservas sigan ahí.
create or replace function public.admin_finish_draw(p_draw uuid, p_number text, p_release_unpaid boolean, p_actor text) returns jsonb
language plpgsql set search_path = public as $$
declare
  d draws; board jsonb; k text; prize text; pair text; num int; h jsonb; first_time boolean;
begin
  if p_number is null or p_number !~ '^\d{4}$' then raise exception 'invalid_lottery_number'; end if;
  select * into d from draws where id = p_draw for update;
  if not found then raise exception 'draw_not_found'; end if;
  if d.status = 'draft' then raise exception 'draw_not_started'; end if;

  perform release_expired(p_draw);
  first_time := d.final_board is null;
  if first_time then
    select jsonb_object_agg(rn.number::text, jsonb_build_object(
             'status', rn.status, 'paid', rn.paid_amount, 'res', rn.reservation_id, 'code', r.code,
             'name', r.customer_name, 'contact', r.contact, 'country', r.country_code, 'key', r.contact_key))
      into board
      from raffle_numbers rn left join reservations r on r.id = rn.reservation_id
     where rn.draw_id = p_draw;
  else
    board := d.final_board;
  end if;

  delete from draw_winners where draw_id = p_draw;
  foreach k in array array['last2', 'first2', 'middle2'] loop
    prize := case k when 'last2' then d.prize_last2 when 'first2' then d.prize_first2 else d.prize_middle2 end;
    continue when prize is null or prize = '';
    pair := case k when 'last2' then substr(p_number, 3, 2) when 'first2' then substr(p_number, 1, 2) else substr(p_number, 2, 2) end;
    num := pair::int;
    h := board -> (num::text);
    insert into draw_winners (draw_id, prize_key, number, prize, reservation_id, customer_name, contact, country_code, contact_key, holder_status)
    values (p_draw, k, num, prize, nullif(h ->> 'res', '')::uuid, h ->> 'name', h ->> 'contact', h ->> 'country', h ->> 'key',
            case h ->> 'status' when 'paid' then 'paid' when 'reserved' then 'reserved' else 'free' end);
  end loop;

  update draws
     set winning_number = p_number, status = 'finished', finished_at = coalesce(finished_at, now()), final_board = board
   where id = p_draw;

  -- Lo que nadie pagó no participa: se libera (ya quedó guardado en el tablero congelado).
  if first_time and coalesce(p_release_unpaid, false) then
    update raffle_numbers rn
       set status = 'available', hold_token = null, reservation_id = null, expires_at = null, updated_at = now()
     where rn.draw_id = p_draw and (rn.status = 'held' or (rn.status = 'reserved' and rn.paid_amount = 0));
  end if;

  insert into audit_log (actor, action, draw_id, detail)
  values (coalesce(p_actor, 'admin'), case when first_time then 'finalizar' else 'corregir_resultado' end, p_draw,
          jsonb_build_object('number', p_number));

  return jsonb_build_object('winners', coalesce((
    select jsonb_agg(to_jsonb(w) order by w.prize_key) from draw_winners w where w.draw_id = p_draw), '[]'::jsonb));
end $$;

-- ───────────────────────── 8) Estadísticas ─────────────────────────

-- Resumen por sorteo (para la lista de sorteos anteriores).
create or replace function public.admin_draws_summary() returns table (
  draw_id uuid, collected bigint, customers int, numbers_paid int, numbers_reserved int
) language sql stable set search_path = public as $$
  select d.id,
         coalesce((select sum(p.amount) from payments p where p.draw_id = d.id and p.voided_at is null), 0)::bigint,
         (select count(distinct r.contact_key) from reservations r where r.draw_id = d.id)::int,
         (select count(*) from raffle_numbers n where n.draw_id = d.id and n.status = 'paid')::int,
         (select count(*) from raffle_numbers n where n.draw_id = d.id and n.status = 'reserved')::int
    from draws d
$$;

-- Por cliente, en los sorteos cuya fecha cae entre p_from y p_to (null = sin límite). Los borradores no cuentan.
--  números pagados: completamente pagados · perdidos: reservados que nunca se pagaron (vencieron, se liberaron o el
--  sorteo ya terminó) · pendientes: aún pueden pagarse (sorteo abierto o con la venta cerrada pero sin jugar).
--  puntual: pagó dentro del plazo de reserva que tenía el sorteo.
create or replace function public.admin_customer_stats(p_from date default null, p_to date default null) returns table (
  contact_key text, customer_name text, contact text, country_code text,
  draws_reserved int, draws_paid int,
  numbers_reserved int, numbers_paid int, numbers_lost int, numbers_pending int, numbers_on_time int,
  total_paid bigint, avg_hours_to_pay numeric, wins int, first_at timestamptz, last_at timestamptz
) language sql stable set search_path = public as $$
  with res as (
    select r.id, r.contact_key, r.customer_name, r.contact, r.country_code, r.created_at, r.draw_id, r.numbers,
           d.price_per_number as price, d.reservation_hours as hrs, d.status as dstatus
      from reservations r join draws d on d.id = r.draw_id
     where d.status <> 'draft'
       and (p_from is null or d.draw_date >= p_from) and (p_to is null or d.draw_date <= p_to)
  ), pn as (
    select p.reservation_id, p.number, sum(p.amount) as paid, max(p.paid_at) as done_at
      from payments p where p.voided_at is null group by p.reservation_id, p.number
  ), full_pn as (
    select res.id as res_id,
           extract(epoch from (pn.done_at - res.created_at)) / 3600.0 as hours,
           (pn.done_at - res.created_at) <= make_interval(hours => res.hrs) as on_time
      from res join pn on pn.reservation_id = res.id
     where pn.paid >= res.price
  ), pend as (
    select rn.reservation_id as res_id, count(*) as n
      from raffle_numbers rn join res on res.id = rn.reservation_id
     where rn.status = 'reserved' and res.dstatus in ('open', 'closed')
     group by rn.reservation_id
  ), per_res as (
    select res.*,
           coalesce((select count(*) from full_pn f where f.res_id = res.id), 0)::int as npaid,
           coalesce((select sum(f.hours) from full_pn f where f.res_id = res.id), 0) as hsum,
           coalesce((select count(*) from full_pn f where f.res_id = res.id and f.on_time), 0)::int as nontime,
           coalesce((select pend.n from pend where pend.res_id = res.id), 0)::int as npend,
           coalesce((select sum(pn.paid) from pn where pn.reservation_id = res.id), 0)::bigint as money
      from res
  ), sized as (
    select per_res.*, greatest(cardinality(per_res.numbers), per_res.npaid + per_res.npend) as nres from per_res
  )
  select s.contact_key,
         (array_agg(s.customer_name order by s.created_at desc))[1],
         (array_agg(s.contact order by s.created_at desc))[1],
         (array_agg(s.country_code order by s.created_at desc))[1],
         count(distinct s.draw_id)::int,
         (count(distinct s.draw_id) filter (where s.npaid > 0))::int,
         sum(s.nres)::int, sum(s.npaid)::int, sum(greatest(s.nres - s.npaid - s.npend, 0))::int, sum(s.npend)::int, sum(s.nontime)::int,
         sum(s.money)::bigint,
         case when sum(s.npaid) > 0 then round(sum(s.hsum) / sum(s.npaid), 1) end,
         (select count(*) from draw_winners w join draws d2 on d2.id = w.draw_id
           where w.contact_key = s.contact_key and w.holder_status = 'paid'
             and (p_from is null or d2.draw_date >= p_from) and (p_to is null or d2.draw_date <= p_to))::int,
         min(s.created_at), max(s.created_at)
    from sized s
   group by s.contact_key
   order by sum(s.money) desc, sum(s.npaid) desc
$$;

-- ───────────────────────── 9) Permisos ─────────────────────────
alter table public.payments enable row level security;
alter table public.draw_winners enable row level security;

revoke all on all tables in schema public from anon, authenticated;
grant all on all tables in schema public to service_role;
alter default privileges revoke execute on functions from public;
alter default privileges in schema public revoke execute on functions from anon, authenticated;
alter default privileges in schema public grant execute on functions to service_role;
revoke all on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;
