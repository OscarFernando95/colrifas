import type { APIRoute } from 'astro';
import { isAuthed, json } from '../../../lib/auth';
import { db, dbConfigured, dbError, needsMigration } from '../../../lib/db';

export const prerender = false;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const fail = (error: string, status = 400, code = 'invalid') => json({ error, code }, status);

/**
 * Estadísticas de clientes en los sorteos cuya fecha cae dentro del rango (sin rango = todos).
 *  /api/admin/estadisticas?from=2026-11-01&to=2026-12-31            → todos los clientes del rango
 *  /api/admin/estadisticas?from=…&to=…&customer=3001234567          → historial de un cliente
 * La clave del cliente es su contacto normalizado (el mismo celular escrito distinto es el mismo cliente).
 */
export const GET: APIRoute = async ({ request, cookies }) => {
  if (!isAuthed({ cookies })) return fail('Sesión vencida', 401, 'auth');
  if (!dbConfigured()) return fail('Faltan SUPABASE_URL o SUPABASE_SERVICE_ROLE_KEY en las variables de entorno.', 500, 'no_db');

  const q = new URL(request.url).searchParams;
  const from = q.get('from') || null, to = q.get('to') || null;
  if ((from && !DATE.test(from)) || (to && !DATE.test(to))) return fail('Las fechas deben ser AAAA-MM-DD.');
  if (from && to && from > to) return fail('La fecha inicial no puede ser posterior a la final.');
  const customer = q.get('customer');
  if (customer !== null && !/^(@[a-z0-9._]{3,35}|\d{7,15})$/.test(customer)) return fail('Cliente inválido.');

  try {
    // Sorteos del rango (los borradores no cuentan)
    let dq = db().from('draws').select('id,name,draw_date,status,price_per_number,reservation_hours,winning_number').neq('status', 'draft').order('draw_date', { ascending: false });
    if (from) dq = dq.gte('draw_date', from);
    if (to) dq = dq.lte('draw_date', to);
    const draws = await dq;
    if (draws.error) throw draws.error;

    if (!customer) {
      const stats = await db().rpc('admin_customer_stats', { p_from: from, p_to: to });
      if (stats.error) throw stats.error;
      return json({ from, to, draws: draws.data, customers: stats.data });
    }

    // Historial de un cliente: sus reservas en esos sorteos, con los pagos de cada número
    const ids = draws.data.map((d) => d.id);
    if (!ids.length) return json({ from, to, draws: [], reservations: [], payments: [], numbers: [], winners: [] });
    const res = await db().from('reservations').select('id,code,draw_id,customer_name,contact,country_code,source,created_at,numbers').eq('contact_key', customer).in('draw_id', ids).order('created_at', { ascending: false });
    if (res.error) throw res.error;
    const rids = res.data.map((r) => r.id);
    const [pay, nums, win] = await Promise.all([
      rids.length ? db().from('payments').select('reservation_id,number,amount,paid_at,voided_at').in('reservation_id', rids).order('paid_at') : { data: [], error: null },
      rids.length ? db().from('raffle_numbers').select('reservation_id,number,status,paid_amount').in('reservation_id', rids) : { data: [], error: null },
      db().from('draw_winners').select('draw_id,prize_key,number,prize,holder_status').eq('contact_key', customer).in('draw_id', ids),
    ]);
    for (const r of [pay, nums, win]) if (r.error) throw r.error;
    return json({ from, to, draws: draws.data, reservations: res.data, payments: pay.data, numbers: nums.data, winners: win.data });
  } catch (e) {
    if (needsMigration(e as { message?: string; code?: string })) {
      return fail('Falta ejecutar la migración 0003 en Supabase (SQL Editor) para ver las estadísticas.', 409, 'needs_migration');
    }
    const err = dbError(e as { message?: string });
    return fail(err.error, err.status, err.code);
  }
};
