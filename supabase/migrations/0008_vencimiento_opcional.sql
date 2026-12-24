-- COLRIFAS · vencimiento automático opcional por sorteo.
-- Ejecutar después de 0007. Se puede correr más de una vez.
--
-- Hasta ahora toda reserva sin pagar se liberaba sola pasadas las "horas de reserva" del sorteo, y los encargados no
-- siempre se enteraban de a quién pertenecían los números liberados. Con auto_release = false las reservas de ese sorteo
-- NO vencen: solo las libera el equipo a mano (queda en el historial quién y cuándo). Los sorteos que ya existen siguen
-- con vencimiento (true), así que nada cambia para ellos. Los sorteos nuevos nacen SIN vencimiento (false): hay que
-- encenderlo a propósito al crearlos.
alter table public.draws add column if not exists auto_release boolean not null default true;
alter table public.draws alter column auto_release set default false;
comment on column public.draws.auto_release is 'true = las reservas sin pagar se liberan solas a las reservation_hours. false = no vencen, solo las libera el equipo.';

-- Mismas funciones de la 0003; lo único que cambia es la línea que calcula "exp" (null = sin vencimiento).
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
  exp := case when d.auto_release then now() + make_interval(hours => d.reservation_hours) else null end;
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

  exp := case when p_paid or not d.auto_release then null else now() + make_interval(hours => d.reservation_hours) end;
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
-- Cambia el vencimiento automático de un sorteo YA creado y ajusta también sus reservas sin pagar que ya existen:
--   apagar  → las reservas con fecha de vencimiento dejan de vencer (expires_at = null).
--   encender → las reservas sin vencimiento empiezan a contar desde ahora (ahora + reservation_hours). No se cuenta desde
--              que se hicieron para no liberar de golpe reservas viejas apenas se enciende.
-- Los números en "retención" (cliente eligiendo en la web) y los ya pagados no se tocan. Queda en el historial.
create or replace function public.admin_set_auto_release(p_draw uuid, p_on boolean, p_actor text) returns integer
language plpgsql set search_path = public as $$
declare d draws; n int;
begin
  select * into d from draws where id = p_draw for update;
  if not found then raise exception 'draw_not_found'; end if;
  if d.auto_release is not distinct from p_on then return 0; end if;
  perform release_expired(p_draw); -- si estaba encendido, lo que ya venció se libera antes de seguir
  update draws set auto_release = p_on where id = p_draw;
  if p_on then
    update raffle_numbers rn set expires_at = now() + make_interval(hours => d.reservation_hours), updated_at = now()
     where rn.draw_id = p_draw and rn.status = 'reserved' and rn.paid_amount = 0 and rn.expires_at is null;
  else
    update raffle_numbers rn set expires_at = null, updated_at = now()
     where rn.draw_id = p_draw and rn.status = 'reserved' and rn.paid_amount = 0 and rn.expires_at is not null;
  end if;
  get diagnostics n = row_count;
  insert into audit_log (actor, action, draw_id, detail)
  values (coalesce(p_actor, 'admin'), 'vencimiento_auto', p_draw, jsonb_build_object('on', p_on, 'reservas_ajustadas', n));
  return n;
end $$;

revoke all on function public.admin_set_auto_release(uuid, boolean, text) from public, anon, authenticated;
grant execute on function public.admin_set_auto_release(uuid, boolean, text) to service_role;

-- Avisa a la API de Supabase que el esquema cambió, para que la columna nueva se vea de inmediato.
notify pgrst, 'reload schema';
