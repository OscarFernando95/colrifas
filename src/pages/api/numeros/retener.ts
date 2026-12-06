import type { APIRoute } from 'astro';
import { json, sameOriginJson } from '../../../lib/auth';
import { db, dbConfigured, dbError, saleDraw } from '../../../lib/db';
import { clientIp, rateLimited } from '../../../lib/limits';

export const prerender = false;

/** "Estos son los números que quiero": los deja retenidos unos minutos y devuelve los que de verdad quedaron míos. */
export const POST: APIRoute = async ({ request, clientAddress }) => {
  if (!dbConfigured() || !sameOriginJson(request)) return json({ error: 'No disponible' }, 403);
  if (rateLimited('hold', clientIp(request, clientAddress), 60, 60_000)) return json({ error: 'Demasiadas acciones seguidas. Espera un momento.' }, 429);

  const body = await request.json().catch(() => null);
  const token = typeof body?.token === 'string' ? body.token : '';
  const numbers = Array.isArray(body?.numbers) ? body.numbers : null;
  if (!numbers || numbers.length > 100 || !numbers.every((n: unknown) => Number.isInteger(n))) return json({ error: 'Selección inválida.' }, 400);

  try {
    const draw = await saleDraw(body?.draw);
    if (!draw) return json({ error: 'La venta de este sorteo no está abierta.' }, 409);
    const { data, error } = await db().rpc('hold_numbers', { p_draw: draw.id, p_numbers: numbers, p_token: token });
    if (error) throw error;
    return json({ held: data as number[] });
  } catch (e) {
    const err = dbError(e as { message?: string });
    return json({ error: err.error }, err.status);
  }
};
