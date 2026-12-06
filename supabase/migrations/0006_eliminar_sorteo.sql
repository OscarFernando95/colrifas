-- COLRIFAS · eliminar sorteos de prueba desde el panel.
-- Ejecutar después de 0005. Se puede correr más de una vez.
--
-- Solo se puede eliminar un sorteo que NO esté finalizado y que NUNCA haya tenido un pago registrado (ni siquiera uno
-- ya anulado): ahí hay historial real y no se toca. Se borran el sorteo, sus números, sus reservas y su historial.
-- Queda una anotación de quién lo eliminó (sin ligarla al sorteo, que ya no existe).
create or replace function public.admin_delete_draw(p_draw uuid, p_actor text) returns jsonb
language plpgsql set search_path = public as $$
declare d draws; n_res int;
begin
  select * into d from draws where id = p_draw for update;
  if not found then raise exception 'draw_not_found'; end if;
  if d.status = 'finished' then raise exception 'draw_finished'; end if;
  if exists (select 1 from payments where draw_id = p_draw)
     or exists (select 1 from raffle_numbers where draw_id = p_draw and paid_amount > 0) then
    raise exception 'draw_has_payments';
  end if;

  select count(*) into n_res from reservations where draw_id = p_draw;
  delete from draw_winners where draw_id = p_draw;
  delete from audit_log where draw_id = p_draw;
  -- Los números no pueden quedar "reservados" sin reserva: se dejan libres antes de borrar las reservas.
  update raffle_numbers
     set status = 'available', reservation_id = null, hold_token = null, expires_at = null, paid_amount = 0
   where draw_id = p_draw;
  delete from reservations where draw_id = p_draw;
  delete from draws where id = p_draw; -- sus 100 números se borran en cascada

  insert into audit_log (actor, action, draw_id, detail)
  values (coalesce(p_actor, 'admin'), 'eliminar_sorteo', null,
          jsonb_build_object('name', d.name, 'date', d.draw_date, 'status', d.status, 'reservations', n_res));
  return jsonb_build_object('name', d.name, 'reservations', n_res);
end $$;

revoke all on function public.admin_delete_draw(uuid, text) from public, anon, authenticated;
grant execute on function public.admin_delete_draw(uuid, text) to service_role;
