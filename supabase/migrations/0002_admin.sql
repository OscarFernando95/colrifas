-- COLRIFAS · panel de administración de números.
-- Ejecutar después de 0001_numeros.sql. Se puede correr más de una vez.

-- 1) El historial no se pierde: un sorteo con reservas ya no se puede borrar (se cierra, no se elimina).
--    Esto también es lo que permite, más adelante, saber quiénes son los clientes que más compran.
alter table public.reservations drop constraint if exists reservations_draw_id_fkey;
alter table public.reservations
  add constraint reservations_draw_id_fkey foreign key (draw_id) references public.draws (id) on delete restrict;

-- 2) Corregir los datos de un cliente (por ejemplo, un celular mal escrito). Misma validación que al reservar.
create or replace function public.admin_update_reservation(
  p_id uuid, p_name text, p_contact text, p_country text, p_actor text
) returns void
language plpgsql set search_path = public as $$
declare nm text := btrim(coalesce(p_name, '')); err text; ct text; r reservations;
begin
  select * into r from reservations where id = p_id for update;
  if not found then raise exception 'reservation_not_found'; end if;
  if char_length(nm) < 1 or char_length(nm) > 80 then raise exception 'invalid_name'; end if;
  err := contact_error(p_contact);
  if err is not null then raise exception 'invalid_contact' using detail = err; end if;
  if p_country is null or p_country !~ '^\d{1,4}$' then raise exception 'invalid_country'; end if;

  ct := contact_normalize(p_contact);
  update reservations
     set customer_name = nm, contact = ct, contact_key = contact_canonical(ct), country_code = p_country
   where id = p_id;
  insert into audit_log (actor, action, draw_id, reservation_id, detail)
  values (coalesce(p_actor, 'admin'), 'editar_cliente', r.draw_id, p_id,
          jsonb_build_object('antes', jsonb_build_object('name', r.customer_name, 'contact', r.contact),
                             'despues', jsonb_build_object('name', nm, 'contact', ct)));
end $$;

-- 3) Permisos: las funciones nuevas tampoco son accesibles desde el navegador, ahora ni en el futuro.
--    Postgres da EXECUTE a todo el mundo (PUBLIC) por defecto: eso solo se quita SIN "in schema".
--    Supabase además se lo da a anon/authenticated con un permiso propio del esquema public.
alter default privileges revoke execute on functions from public;
alter default privileges in schema public revoke execute on functions from anon, authenticated;
alter default privileges in schema public grant execute on functions to service_role;
revoke all on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;
