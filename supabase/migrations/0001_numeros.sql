-- COLRIFAS · selección y reserva de números.
--
-- Principios:
--  * La base de datos es la autoridad: toda regla (bloqueos, expiración, límites, validación del contacto)
--    vive aquí, en funciones SQL, para que la web y, más adelante, la app Android apliquen exactamente lo mismo.
--  * Nadie accede a las tablas desde el navegador: RLS activo sin políticas y funciones solo para service_role.
--    Todo pasa por el servidor de la web (que usa la clave service_role).
--  * Los números se bloquean con UPDATE condicional bajo bloqueo de fila: si dos personas piden el mismo número a la vez,
--    solo una lo consigue.
--
-- Estados de un número: available → held (en selección, corto) → reserved (con datos del cliente) → paid.

-- ───────────────────────── Contacto: celular o @usuario de WhatsApp ─────────────────────────
-- Espejo de ContactId.kt de la app Android. Si cambia una regla, cámbiala en los dos lados.

create or replace function public.contact_canonical(v text) returns text
language sql immutable set search_path = public as $$
  select case
    when btrim(coalesce(v, '')) = '' then ''
    when left(btrim(v), 1) = '@' then '@' || lower(btrim(substr(btrim(v), 2)))
    else regexp_replace(v, '\D', '', 'g')
  end
$$;

-- Como lo escribió el usuario: el @usuario se conserva; al celular se le quitan los espacios.
create or replace function public.contact_normalize(v text) returns text
language sql immutable set search_path = public as $$
  select case when left(btrim(coalesce(v, '')), 1) = '@' then btrim(v) else replace(btrim(coalesce(v, '')), ' ', '') end
$$;

-- Devuelve el motivo del error, o null si el contacto es válido.
create or replace function public.contact_error(v text) returns text
language plpgsql immutable set search_path = public as $$
declare
  t text := btrim(coalesce(v, ''));
  h text;
  last_seg text;
  digits int;
begin
  if t = '' then return 'Ingresa un celular o @usuario'; end if;
  if left(t, 1) = '@' then
    h := btrim(substr(t, 2));
    if char_length(h) < 3 or char_length(h) > 35 then return 'El usuario debe tener entre 3 y 35 caracteres'; end if;
    if h !~ '^[a-z0-9._]+$' then return 'Solo minúsculas (a-z), números, puntos y guiones bajos'; end if;
    if h like 'www.%' then return 'El usuario no puede empezar con "www."'; end if;
    if position('.' in h) > 0 then
      last_seg := substring(h from '[^.]*$');
      if last_seg = any (array['com','net','org','io','co','info','biz','app','xyz','me','tv','gov','edu','dev',
                               'online','site','store','shop','tech','link','click','live','news']) then
        return 'El usuario no puede terminar en un dominio (.com, .net, ...)';
      end if;
    end if;
    if h !~ '[a-z]' then return 'El usuario debe incluir al menos una letra'; end if;
  else
    digits := char_length(regexp_replace(t, '\D', '', 'g'));
    if digits < 7 or digits > 15 then return 'Número de celular inválido'; end if;
  end if;
  return null;
end $$;

-- ───────────────────────── Tablas ─────────────────────────

create table if not exists public.draws (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 80),
  draw_date date not null,
  price_per_number integer not null check (price_per_number > 0),
  prize_last2 text,
  prize_first2 text,
  prize_middle2 text,
  status text not null default 'draft' check (status in ('draft', 'open', 'closed')),
  -- Cuánto dura el bloqueo mientras el cliente elige.
  hold_minutes integer not null default 5 check (hold_minutes between 1 and 60),
  -- Cuánto dura una reserva sin pagar antes de liberarse sola.
  reservation_hours integer not null default 24 check (reservation_hours between 1 and 720),
  max_numbers_per_reservation integer not null default 10 check (max_numbers_per_reservation between 1 and 100),
  max_unpaid_per_contact integer not null default 20 check (max_unpaid_per_contact between 1 and 100),
  winning_number text check (winning_number ~ '^\d{4}$'),
  created_at timestamptz not null default now()
);
-- Por ahora, un solo sorteo abierto a la vez. Para permitir varios, basta con borrar este índice.
create unique index if not exists draws_one_open on public.draws ((true)) where status = 'open';

create table if not exists public.reservations (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  draw_id uuid not null references public.draws (id) on delete cascade,
  customer_name text not null check (char_length(customer_name) between 1 and 80),
  contact text not null,
  contact_key text not null,
  country_code text not null default '57' check (country_code ~ '^\d{1,4}$'),
  source text not null default 'web' check (source in ('web', 'admin')),
  created_at timestamptz not null default now()
);
create index if not exists reservations_contact on public.reservations (draw_id, contact_key);

create table if not exists public.raffle_numbers (
  draw_id uuid not null references public.draws (id) on delete cascade,
  number smallint not null check (number between 0 and 99),
  status text not null default 'available' check (status in ('available', 'held', 'reserved', 'paid')),
  hold_token text,
  reservation_id uuid references public.reservations (id),
  -- Abono acumulado de este número (igual que la app). Cuando llega al precio, pasa a 'paid'.
  paid_amount integer not null default 0 check (paid_amount >= 0),
  -- held: fin del bloqueo · reserved: fin de la reserva · null: no vence.
  expires_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (draw_id, number),
  check (status <> 'held' or (hold_token is not null and expires_at is not null)),
  check (status not in ('reserved', 'paid') or reservation_id is not null)
);
create index if not exists raffle_numbers_status on public.raffle_numbers (draw_id, status);
create index if not exists raffle_numbers_token on public.raffle_numbers (hold_token) where hold_token is not null;

create table if not exists public.audit_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor text not null,
  action text not null,
  draw_id uuid,
  numbers int[],
  reservation_id uuid,
  detail jsonb
);

-- Cada sorteo nace con sus 100 números (00–99).
create or replace function public.draws_seed_numbers() returns trigger
language plpgsql set search_path = public as $$
begin
  insert into raffle_numbers (draw_id, number) select new.id, g from generate_series(0, 99) g;
  return new;
end $$;
drop trigger if exists draws_seed on public.draws;
create trigger draws_seed after insert on public.draws for each row execute function public.draws_seed_numbers();

-- ───────────────────────── Utilidades internas ─────────────────────────

-- Valida (0–99) y quita repetidos.
create or replace function public.clean_numbers(p int[]) returns int[]
language plpgsql immutable set search_path = public as $$
declare out int[];
begin
  out := array(select distinct x from unnest(coalesce(p, '{}'::int[])) x order by x);
  if exists (select 1 from unnest(out) x where x < 0 or x > 99) then raise exception 'bad_number'; end if;
  return out;
end $$;

create or replace function public.new_reservation_code() returns text
language plpgsql set search_path = public as $$
declare c text; i int;
begin
  loop
    c := '';
    -- Sin letras ni cifras que se confunden (0/O, 1/I/L).
    for i in 1..5 loop
      c := c || substr('ABCDEFGHJKMNPQRSTUVWXYZ23456789', 1 + floor(random() * 31)::int, 1);
    end loop;
    exit when not exists (select 1 from reservations r where r.code = c);
  end loop;
  return c;
end $$;

-- Libera los bloqueos y reservas vencidos. Se llama al inicio de cada lectura/escritura: no hace falta un cron.
-- Una reserva con algún abono nunca vence.
create or replace function public.release_expired(p_draw uuid default null) returns integer
language plpgsql set search_path = public as $$
declare n integer;
begin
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

-- ───────────────────────── Público: tablero, selección y reserva ─────────────────────────

-- Estado de los 100 números, sin ningún dato personal. `mine` marca los que retiene este visitante.
create or replace function public.board(p_draw uuid, p_token text default null)
returns table (num int, state text, mine boolean, held_until timestamptz)
language plpgsql set search_path = public as $$
begin
  perform release_expired(p_draw);
  return query
    select n.number::int, n.status,
           (n.status = 'held' and p_token is not null and n.hold_token = p_token),
           case when n.status = 'held' and p_token is not null and n.hold_token = p_token then n.expires_at end
      from raffle_numbers n where n.draw_id = p_draw order by n.number;
end $$;

-- "Estos son los números que quiero": deja retenidos los que estén libres (o ya míos) y suelta el resto.
-- Devuelve los que realmente quedaron retenidos; los demás los tiene otra persona.
create or replace function public.hold_numbers(p_draw uuid, p_numbers int[], p_token text) returns int[]
language plpgsql set search_path = public as $$
declare d draws; nums int[]; held int[];
begin
  if p_token is null or char_length(p_token) < 16 then raise exception 'bad_token'; end if;
  select * into d from draws where id = p_draw;
  if not found or d.status <> 'open' then raise exception 'draw_closed'; end if;
  nums := clean_numbers(p_numbers);
  if cardinality(nums) > d.max_numbers_per_reservation then raise exception 'too_many'; end if;

  perform release_expired(p_draw);
  -- Bloqueo en orden fijo para que dos clientes a la vez nunca se queden esperándose.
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

-- Convierte lo que el visitante tiene retenido en una reserva a nombre del cliente.
-- Errores: draw_closed, invalid_name, invalid_contact (detail = motivo), bad_selection, hold_lost, too_many_pending.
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
  if not found or d.status <> 'open' then raise exception 'draw_closed'; end if;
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
  insert into reservations (code, draw_id, customer_name, contact, contact_key, country_code, source)
  values (cd, p_draw, nm, ct, ck, p_country, 'web') returning id into res_id;

  update raffle_numbers rn
     set status = 'reserved', reservation_id = res_id, hold_token = null, expires_at = exp, updated_at = now()
   where rn.draw_id = p_draw and rn.number = any (nums);

  insert into audit_log (actor, action, draw_id, numbers, reservation_id) values ('web', 'reservar', p_draw, nums, res_id);
  return jsonb_build_object('id', res_id, 'code', cd, 'numbers', to_jsonb(nums),
                            'total', cardinality(nums) * d.price_per_number, 'expires_at', exp);
end $$;

-- ───────────────────────── Equipo (panel admin) ─────────────────────────
-- p_actor = quién lo hizo, para el historial.

-- Asigna números libres a un cliente (venta por fuera de la web). Pagados o solo reservados.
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
  insert into reservations (code, draw_id, customer_name, contact, contact_key, country_code, source)
  values (cd, p_draw, nm, ct, ck, p_country, 'admin') returning id into res_id;

  exp := case when p_paid then null else now() + make_interval(hours => d.reservation_hours) end;
  update raffle_numbers rn
     set status = case when p_paid then 'paid' else 'reserved' end,
         reservation_id = res_id, hold_token = null, expires_at = exp,
         paid_amount = case when p_paid then d.price_per_number else 0 end, updated_at = now()
   where rn.draw_id = p_draw and rn.number = any (nums);

  insert into audit_log (actor, action, draw_id, numbers, reservation_id, detail)
  values (coalesce(p_actor, 'admin'), 'asignar', p_draw, nums, res_id, jsonb_build_object('paid', p_paid));
  return jsonb_build_object('id', res_id, 'code', cd, 'numbers', to_jsonb(nums));
end $$;

-- Marca como pagados números que están reservados.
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

  update raffle_numbers rn
     set status = 'paid', paid_amount = d.price_per_number, expires_at = null, updated_at = now()
   where rn.draw_id = p_draw and rn.number = any (nums);
  insert into audit_log (actor, action, draw_id, numbers) values (coalesce(p_actor, 'admin'), 'pagar', p_draw, nums);
end $$;

-- Registra un abono a un número reservado. Al completar el precio pasa a pagado.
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
  -- Con un abono ya no vence: el equipo decide si se libera.
  update raffle_numbers rn
     set paid_amount = paid, status = case when paid >= d.price_per_number then 'paid' else 'reserved' end,
         expires_at = null, updated_at = now()
   where rn.draw_id = p_draw and rn.number = p_number;
  insert into audit_log (actor, action, draw_id, numbers, reservation_id, detail)
  values (coalesce(p_actor, 'admin'), 'abono', p_draw, array[p_number], r.reservation_id,
          jsonb_build_object('amount', p_amount, 'total_paid', paid));
  return jsonb_build_object('paid_amount', paid, 'status', case when paid >= d.price_per_number then 'paid' else 'reserved' end);
end $$;

-- Libera números (de cualquier estado). Si ya tenían pagos, exige p_force para no perder plata por accidente.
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

  update raffle_numbers rn
     set status = 'available', hold_token = null, reservation_id = null, paid_amount = 0, expires_at = null, updated_at = now()
   where rn.draw_id = p_draw and rn.number = any (nums) and rn.status <> 'available';
  insert into audit_log (actor, action, draw_id, numbers, detail)
  values (coalesce(p_actor, 'admin'), 'liberar', p_draw, nums, jsonb_build_object('paid_amount_lost', paid_total));
end $$;

-- Cambia el vencimiento de reservas sin abonos. p_hours = 0 → no vence nunca (solo la libera el equipo).
create or replace function public.admin_extend(p_draw uuid, p_numbers int[], p_hours int, p_actor text) returns void
language plpgsql set search_path = public as $$
declare nums int[]; exp timestamptz;
begin
  if p_hours is null or p_hours < 0 or p_hours > 720 then raise exception 'bad_hours'; end if;
  if not exists (select 1 from draws where id = p_draw) then raise exception 'draw_not_found'; end if;
  nums := clean_numbers(p_numbers);
  if cardinality(nums) = 0 then raise exception 'bad_selection'; end if;
  perform release_expired(p_draw);
  exp := case when p_hours = 0 then null else now() + make_interval(hours => p_hours) end;
  update raffle_numbers rn set expires_at = exp, updated_at = now()
   where rn.draw_id = p_draw and rn.number = any (nums) and rn.status = 'reserved' and rn.paid_amount = 0;
  insert into audit_log (actor, action, draw_id, numbers, detail)
  values (coalesce(p_actor, 'admin'), 'extender', p_draw, nums, jsonb_build_object('hours', p_hours));
end $$;

-- ───────────────────────── Permisos ─────────────────────────
-- Nada es accesible desde el navegador (anon / authenticated). Solo el servidor, con service_role.

alter table public.draws enable row level security;
alter table public.reservations enable row level security;
alter table public.raffle_numbers enable row level security;
alter table public.audit_log enable row level security;

revoke all on all tables in schema public from anon, authenticated;
revoke all on all functions in schema public from public, anon, authenticated;
grant all on all tables in schema public to service_role;
grant execute on all functions in schema public to service_role;
