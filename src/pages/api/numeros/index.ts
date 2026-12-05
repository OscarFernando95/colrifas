import type { APIRoute } from 'astro';
import { json } from '../../../lib/auth';
import { db, dbConfigured, dbError, openDraw } from '../../../lib/db';
import { clientIp, rateLimited } from '../../../lib/limits';

export const prerender = false;

/**
 * Estado del sorteo abierto y de sus 100 números. Sin datos personales de nadie.
 * El visitante manda su token (cabecera x-token) para saber cuáles números tiene él retenidos.
 */
export const GET: APIRoute = async ({ request, clientAddress }) => {
  if (!dbConfigured()) return json({ draw: null });
  if (rateLimited('board', clientIp(request, clientAddress), 90, 60_000)) return json({ error: 'Demasiadas consultas. Espera un momento.' }, 429);

  try {
    const draw = await openDraw();
    if (!draw) return json({ draw: null });

    const token = request.headers.get('x-token');
    const { data, error } = await db().rpc('board', { p_draw: draw.id, p_token: token && token.length >= 16 ? token : null });
    if (error) throw error;

    return json({
      // Hora del servidor: el cronómetro del cliente no debe depender del reloj de su celular.
      now: new Date().toISOString(),
      draw: {
        id: draw.id,
        name: draw.name,
        date: draw.draw_date,
        price: draw.price_per_number,
        prizes: { last2: draw.prize_last2 ?? '', first2: draw.prize_first2 ?? '', middle2: draw.prize_middle2 ?? '' },
        holdMinutes: draw.hold_minutes,
        reservationHours: draw.reservation_hours,
        maxNumbers: draw.max_numbers_per_reservation,
        closesAt: draw.closes_at ?? null,
        // WhatsApp del equipo elegido para este sorteo (es público: es a donde escribe el cliente).
        teamPhone: draw.teamPhone,
      },
      numbers: (data as { num: number; state: string; mine: boolean; held_until: string | null }[]).map((r) => ({
        n: r.num,
        state: r.state,
        mine: r.mine,
        heldUntil: r.held_until,
      })),
    });
  } catch (e) {
    const err = dbError(e as { message?: string });
    return json({ error: err.error }, err.status);
  }
};
