import type { APIRoute } from 'astro';
import { json, sameOriginJson } from '../../../lib/auth';
import { DEFAULT_COUNTRY, contactError, normalize } from '../../../lib/contact';
import { db, dbConfigured, dbError, saleDraw } from '../../../lib/db';
import { clientIp, rateLimited } from '../../../lib/limits';
import { notifyReservation } from '../../../lib/telegram';

export const prerender = false;

/**
 * Convierte la selección retenida en una reserva a nombre del cliente.
 * Devuelve el código y el resumen; el navegador arma con eso el mensaje para WhatsApp.
 */
export const POST: APIRoute = async ({ request, clientAddress }) => {
  if (!dbConfigured() || !sameOriginJson(request)) return json({ error: 'No disponible' }, 403);
  if (rateLimited('reserve', clientIp(request, clientAddress), 8, 10 * 60_000)) return json({ error: 'Demasiados intentos. Espera unos minutos.' }, 429);

  const body = await request.json().catch(() => null);
  const token = typeof body?.token === 'string' ? body.token : '';
  const numbers = Array.isArray(body?.numbers) ? body.numbers : null;
  const name = typeof body?.name === 'string' ? body.name.trim().replace(/\s+/g, ' ') : '';
  const contact = typeof body?.contact === 'string' ? normalize(body.contact) : '';
  if (!numbers || numbers.length > 100 || !numbers.every((n: unknown) => Number.isInteger(n))) return json({ error: 'Selección inválida.' }, 400);
  if (body?.consent !== true) return json({ error: 'Debes aceptar el tratamiento de tus datos para continuar.' }, 400);
  const bad = contactError(contact);
  if (bad) return json({ error: bad }, 400);

  try {
    const draw = await saleDraw(body?.draw);
    if (!draw) return json({ error: 'La venta de este sorteo no está abierta.' }, 409);
    const { data, error } = await db().rpc('reserve_numbers', {
      p_draw: draw.id,
      p_token: token,
      p_numbers: numbers,
      p_name: name,
      p_contact: contact,
      p_country: DEFAULT_COUNTRY,
    });
    if (error) throw error;
    const r = data as { code: string; numbers: number[]; total: number; expires_at: string };
    // Se espera a que salga: en Vercel lo que queda pendiente al responder puede no ejecutarse.
    await notifyReservation({ code: r.code, name, contact, numbers: r.numbers, total: r.total, drawName: draw.name });
    return json({
      code: r.code,
      numbers: r.numbers,
      total: r.total,
      expiresAt: r.expires_at,
      teamPhone: draw.teamPhone,
      draw: { id: draw.id, name: draw.name, date: draw.date, price: draw.price },
    });
  } catch (e) {
    const err = dbError(e as { message?: string; details?: string });
    return json({ error: err.error }, err.status);
  }
};
