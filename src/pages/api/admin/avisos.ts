import type { APIRoute } from 'astro';
import { isAuthed, json } from '../../../lib/auth';
import { db, dbConfigured, dbError } from '../../../lib/db';

export const prerender = false;

/**
 * Últimas reservas hechas desde la web, de todos los sorteos, para que el panel avise de las nuevas.
 * Solo lee: no libera vencidas ni cambia nada.
 */
export const GET: APIRoute = async ({ cookies }) => {
  if (!isAuthed({ cookies })) return json({ error: 'Sesión vencida', code: 'auth' }, 401);
  if (!dbConfigured()) return json({ reservations: [] });

  try {
    const res = await db().from('reservations').select('id,code,customer_name,draw_id').eq('source', 'web').order('created_at', { ascending: false }).limit(30);
    if (res.error) throw res.error;
    if (!res.data.length) return json({ reservations: [] });

    const [nums, draws] = await Promise.all([
      db().from('raffle_numbers').select('number,reservation_id').in('reservation_id', res.data.map((r) => r.id)).order('number'),
      db().from('draws').select('id,name').in('id', [...new Set(res.data.map((r) => r.draw_id))]),
    ]);
    if (nums.error) throw nums.error;
    if (draws.error) throw draws.error;

    return json({
      reservations: res.data.map((r) => ({
        id: r.id,
        code: r.code,
        name: r.customer_name,
        drawId: r.draw_id,
        drawName: draws.data.find((d) => d.id === r.draw_id)?.name ?? '',
        numbers: nums.data.filter((n) => n.reservation_id === r.id).map((n) => n.number),
      })),
    });
  } catch (e) {
    const err = dbError(e as { message?: string });
    return json({ error: err.error, code: err.code }, err.status);
  }
};
