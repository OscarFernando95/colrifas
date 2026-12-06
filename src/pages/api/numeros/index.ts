import type { APIRoute } from 'astro';
import { json } from '../../../lib/auth';
import { db, dbConfigured, dbError, publicDraws } from '../../../lib/db';
import { clientIp, rateLimited } from '../../../lib/limits';

export const prerender = false;

/**
 * Sorteos visibles en la web (con la venta abierta o cerrada pero en curso) y el tablero de 100 números del elegido
 * (?draw=<id>; si no se pide uno, el primero con venta abierta). Sin datos personales de nadie.
 * El visitante manda su token (cabecera x-token) para saber cuáles números tiene él retenidos.
 */
export const GET: APIRoute = async ({ request, clientAddress }) => {
  if (!dbConfigured()) return json({ draw: null, draws: [] });
  if (rateLimited('board', clientIp(request, clientAddress), 90, 60_000)) return json({ error: 'Demasiadas consultas. Espera un momento.' }, 429);

  try {
    const draws = await publicDraws();
    if (!draws.length) return json({ draw: null, draws: [] });

    const wanted = new URL(request.url).searchParams.get('draw');
    const draw = draws.find((d) => d.id === wanted) ?? draws.find((d) => d.saleOpen) ?? draws[0];

    const token = request.headers.get('x-token');
    const { data, error } = await db().rpc('board', { p_draw: draw.id, p_token: token && token.length >= 16 ? token : null });
    if (error) throw error;

    return json({
      // Hora del servidor: el cronómetro del cliente no debe depender del reloj de su celular.
      now: new Date().toISOString(),
      draws,
      // `draw` es el sorteo del tablero. (También lo leen las páginas que aún tienen la versión anterior del script.)
      draw,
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
