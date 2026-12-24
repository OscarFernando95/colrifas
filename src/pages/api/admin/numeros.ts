import type { APIRoute } from 'astro';
import { isAuthed, json, sameOriginJson } from '../../../lib/auth';
import { DEFAULT_COUNTRY, contactError, normalize } from '../../../lib/contact';
import { db, dbConfigured, dbError, needsMigration } from '../../../lib/db';
import { env } from '../../../lib/env';

export const prerender = false;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const fail = (error: string, status = 400, code = 'invalid') => json({ error, code }, status);
const noDb = () => fail('Faltan SUPABASE_URL o SUPABASE_SERVICE_ROLE_KEY en las variables de entorno.', 500, 'no_db');

/**
 * Estado completo de un sorteo para el panel: tablero, reservas, historial y la lista de sorteos.
 * Antes de leer se liberan los bloqueos y reservas vencidos, para que el equipo vea la realidad.
 */
export const GET: APIRoute = async ({ request, cookies }) => {
  if (!isAuthed({ cookies })) return fail('Sesión vencida', 401, 'auth');
  if (!dbConfigured()) return noDb();

  try {
    const wanted = new URL(request.url).searchParams.get('draw');
    const { data: draws, error } = await db().from('draws').select('*').order('draw_date', { ascending: false }).order('created_at', { ascending: false });
    if (error) throw error;

    // Números de WhatsApp del equipo (migración 0004). null = aún no se ejecutó.
    const tn = await db().from('team_numbers').select('id,label,phone').order('created_at');
    if (tn.error && !needsMigration(tn.error)) throw tn.error;
    const teamNumbers = tn.error ? null : tn.data;

    // Sin ningún sorteo todavía (base en blanco): la misma forma de siempre, con todo vacío.
    if (!draws?.length) return json({ now: new Date().toISOString(), migrated: true, teamNumbers, draws: [], draw: null, numbers: [], reservations: [], audit: [], winners: [], summary: [] });

    const draw = draws.find((d) => d.id === wanted) ?? draws.find((d) => d.status === 'open') ?? draws[0];
    await db().rpc('release_expired', { p_draw: draw.id });

    const [nums, res, aud] = await Promise.all([
      db().from('raffle_numbers').select('number,status,reservation_id,paid_amount,expires_at,updated_at').eq('draw_id', draw.id).order('number'),
      db().from('reservations').select('id,code,customer_name,contact,contact_key,country_code,source,created_at').eq('draw_id', draw.id).order('created_at', { ascending: false }),
      db().from('audit_log').select('id,at,actor,action,numbers,reservation_id,detail').eq('draw_id', draw.id).order('at', { ascending: false }).limit(150),
    ]);
    for (const r of [nums, res, aud]) if (r.error) throw r.error;

    // Ganadores y resumen por sorteo (migración 0003). Si aún no se ejecutó, el panel sigue funcionando sin esto.
    let winners: unknown[] = [], summary: unknown[] = [], migrated = true;
    try {
      const [w, s] = await Promise.all([db().from('draw_winners').select('*').order('prize_key'), db().rpc('admin_draws_summary')]);
      if (w.error || s.error) throw w.error ?? s.error;
      winners = w.data ?? [];
      summary = s.data ?? [];
    } catch (e) {
      if (!needsMigration(e as { message?: string; code?: string })) throw e;
      migrated = false;
    }

    return json({ now: new Date().toISOString(), migrated, teamNumbers, draws, draw, numbers: nums.data, reservations: res.data, audit: aud.data, winners, summary });
  } catch (e) {
    const err = dbError(e as { message?: string });
    return fail(err.error, err.status, err.code);
  }
};

// ---------- Validación de lo que llega del navegador ----------
const intIn = (v: unknown, min: number, max: number): number | null => (Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? (v as number) : null);
const numbersOf = (v: unknown): number[] | null =>
  Array.isArray(v) && v.length >= 1 && v.length <= 100 && v.every((n) => Number.isInteger(n) && n >= 0 && n <= 99) ? (v as number[]) : null;
/** Indicativo que manda quien asigna (la app deja elegir país); si no llega o no es válido, el de Colombia. */
const countryOf = (v: unknown): string => (typeof v === 'string' && /^\d{1,4}$/.test(v) ? v : DEFAULT_COUNTRY);
const strIn = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim().length <= max ? v.trim() : null);

/** undefined = no tocar · '' = quitar el cierre automático · fecha ISO = cerrar la venta a esa hora. */
function closesAtOf(v: unknown): { ok: true; value?: string | null } | { ok: false; error: string } {
  if (v === undefined) return { ok: true };
  if (v === '' || v === null) return { ok: true, value: null };
  if (typeof v !== 'string' || Number.isNaN(Date.parse(v)) || v.length > 40) return { ok: false, error: 'La hora de cierre no es válida.' };
  return { ok: true, value: new Date(v).toISOString() };
}

/** undefined = no tocar · '' = quitar la hora · 'HH:MM' = hora del sorteo en Colombia. */
function timeOf(v: unknown): { ok: true; value?: string | null } | { ok: false; error: string } {
  if (v === undefined) return { ok: true };
  if (v === '' || v === null) return { ok: true, value: null };
  if (typeof v !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) return { ok: false, error: 'La hora del sorteo no es válida.' };
  return { ok: true, value: v };
}

function drawFields(b: any): { ok: true; row: Record<string, unknown> } | { ok: false; error: string } {
  const name = strIn(b?.name, 80), date = strIn(b?.date, 10);
  const price = intIn(b?.price, 1, 10_000_000);
  const hold = intIn(b?.holdMinutes, 1, 60), hours = intIn(b?.reservationHours, 1, 720);
  const max = intIn(b?.maxNumbers, 1, 100), unpaid = intIn(b?.maxUnpaid, 1, 100);
  const prizes = ['last2', 'first2', 'middle2'].map((k) => strIn(b?.prizes?.[k] ?? '', 120));
  if (!name) return { ok: false, error: 'Ponle un nombre al sorteo.' };
  if (!date || !DATE.test(date)) return { ok: false, error: 'Falta la fecha del sorteo.' };
  if (!price) return { ok: false, error: 'El valor de cada número debe ser mayor a cero.' };
  if (!hold || !hours || !max || !unpaid) return { ok: false, error: 'Revisa los tiempos y límites del sorteo.' };
  if (prizes.some((p) => p === null)) return { ok: false, error: 'Revisa los premios.' };
  const closes = closesAtOf(b?.closesAt);
  if (!closes.ok) return closes;
  const time = timeOf(b?.time);
  if (!time.ok) return time;
  // undefined solo cuando la migración 0004 aún no está; si no, elegir el número es obligatorio.
  const team = b?.teamNumberId;
  if (team !== undefined && !(typeof team === 'string' && UUID.test(team))) return { ok: false, error: 'Elige a qué WhatsApp llegan las reservas.' };
  return {
    ok: true,
    row: {
      ...(closes.value !== undefined ? { closes_at: closes.value } : {}),
      ...(time.value !== undefined ? { draw_time: time.value } : {}),
      ...(team !== undefined ? { team_number_id: team } : {}),
      name, draw_date: date, price_per_number: price, hold_minutes: hold, reservation_hours: hours,
      max_numbers_per_reservation: max, max_unpaid_per_contact: unpaid,
      prize_last2: prizes[0] || null, prize_first2: prizes[1] || null, prize_middle2: prizes[2] || null,
    },
  };
}

/** Acciones del equipo. Las reglas (quién puede qué, vencimientos, límites) viven en las funciones SQL. */
export const POST: APIRoute = async ({ request, cookies }) => {
  if (!isAuthed({ cookies })) return fail('Sesión vencida', 401, 'auth');
  if (!sameOriginJson(request)) return fail('No disponible', 403, 'origin');
  if (!dbConfigured()) return noDb();

  const b = await request.json().catch(() => null);
  const action = typeof b?.action === 'string' ? b.action : '';
  const actor = env('ADMIN_USER') || 'admin';
  const draw = typeof b?.draw === 'string' && UUID.test(b.draw) ? b.draw : null;

  try {
    // --- Sorteos ---
    if (action === 'save_draw') {
      const f = drawFields(b);
      if (!f.ok) return fail(f.error);
      if (typeof b.id === 'string' && !UUID.test(b.id)) return fail('Sorteo inválido.');
      // Si la migración 0007 (hora del sorteo) aún no se ejecutó, se guarda todo lo demás y se avisa.
      const write = (row: Record<string, unknown>) => (typeof b.id === 'string'
        ? db().from('draws').update(row).eq('id', b.id).select('id').single()
        : db().from('draws').insert({ ...row, status: 'draft' }).select('id').single());
      // Vencimiento automático (migración 0008). En un sorteo nuevo va dentro de la fila; en uno existente lo cambia la función
      // SQL, que además ajusta las reservas que ya hay. Sin la migración, se guarda todo lo demás y se avisa.
      const editing = typeof b.id === 'string';
      const auto = typeof b.autoRelease === 'boolean' ? b.autoRelease : undefined;
      const row: Record<string, unknown> = { ...f.row, ...(!editing && auto !== undefined ? { auto_release: auto } : {}) };
      let res = await write(row);
      let timeSaved = true, autoSaved = true;
      // Cada columna de una migración pendiente se quita del guardado si la base aún no la tiene.
      for (const col of ['draw_time', 'auto_release'] as const) {
        if (!res.error || !(col in row) || !new RegExp(col).test(res.error.message ?? '')) continue;
        delete row[col];
        res = await write(row);
        if (col === 'draw_time') timeSaved = false;
        else autoSaved = auto !== false; // sin la migración todo vence como siempre: solo avisa si pidieron apagarlo
      }
      if (res.error) throw res.error;
      let released = 0;
      if (editing && auto !== undefined) {
        const cur = await db().from('draws').select('*').eq('id', b.id).single();
        if (cur.error) throw cur.error;
        if (!('auto_release' in cur.data)) autoSaved = auto !== false;
        else {
          const r = await db().rpc('admin_set_auto_release', { p_draw: b.id, p_on: auto, p_actor: actor });
          if (r.error) throw r.error;
          released = Number(r.data) || 0;
        }
      }
      return json({ ok: true, id: res.data.id, timeSaved, autoSaved, adjusted: released });
    }
    // --- Números de WhatsApp del equipo ---
    if (action === 'save_number') {
      const label = strIn(b.label, 40);
      let phone = typeof b.phone === 'string' ? b.phone.replace(/\D/g, '') : '';
      if (phone.length === 10) phone = DEFAULT_COUNTRY + phone;
      if (!label) return fail('Ponle un nombre al número (por ejemplo, quién lo atiende).');
      if (!/^\d{11,15}$/.test(phone)) return fail('Escribe el celular completo, por ejemplo 300 123 4567.');
      if (b.id !== undefined && !(typeof b.id === 'string' && UUID.test(b.id))) return fail('Número inválido.');
      const table = db().from('team_numbers');
      const { error } = b.id ? await table.update({ label, phone }).eq('id', b.id) : await table.insert({ label, phone });
      if (error?.code === '23505') return fail('Ese número ya está registrado.', 409, 'duplicate');
      if (error) throw error;
      return json({ ok: true });
    }
    if (action === 'delete_number') {
      if (!(typeof b.id === 'string' && UUID.test(b.id))) return fail('Número inválido.');
      const used = await db().from('draws').select('name').eq('team_number_id', b.id).neq('status', 'finished').limit(1);
      if (used.error) throw used.error;
      if (used.data.length) return fail(`Lo usa el sorteo "${used.data[0].name}". Cámbiale el número primero.`, 409, 'in_use');
      const { error } = await db().from('team_numbers').delete().eq('id', b.id);
      if (error) throw error;
      return json({ ok: true });
    }
    if (action === 'set_status') {
      if (!draw || !['draft', 'open', 'closed'].includes(b.status)) return fail('Solicitud inválida.');
      const cur = await db().from('draws').select('status').eq('id', draw).maybeSingle();
      if (cur.error) throw cur.error;
      if (!cur.data) return fail('No se encontró el sorteo.', 404, 'draw_not_found');
      if (cur.data.status === 'finished') return fail('Este sorteo ya está finalizado y no se puede reabrir.', 409, 'finished');
      await db().rpc('release_expired', { p_draw: draw }); // pasa a "cerrado" los que ya cumplieron su hora de cierre
      const { error } = await db().from('draws').update({ status: b.status }).eq('id', draw);
      // Solo aparece si todavía no se ejecutó la migración 0005 (que permite varios sorteos abiertos a la vez).
      if (error?.code === '23505') return fail('Ya hay otro sorteo abierto. Para vender varios a la vez falta ejecutar la migración 0005 en Supabase.', 409, 'another_open');
      if (error) throw error;
      return json({ ok: true });
    }

    if (!draw) return fail('Sorteo inválido.');

    // --- Números ---
    const nums = numbersOf(b.numbers);
    const rpc = async (fn: string, args: Record<string, unknown>) => {
      const { data, error } = await db().rpc(fn, args);
      if (error) throw error;
      return json({ ok: true, result: data ?? null });
    };

    if (action === 'finish') {
      const number = typeof b.number === 'string' ? b.number.trim() : '';
      if (!/^\d{4}$/.test(number)) return fail('El resultado de la lotería son 4 cifras, por ejemplo 4719.');
      return await rpc('admin_finish_draw', { p_draw: draw, p_number: number, p_release_unpaid: b.releaseUnpaid === true, p_actor: actor });
    }
    if (action === 'delete_draw') {
      try {
        return await rpc('admin_delete_draw', { p_draw: draw, p_actor: actor });
      } catch (e) {
        if (needsMigration(e as { message?: string; code?: string })) return fail('Falta ejecutar la migración 0006 en Supabase (SQL Editor) para poder eliminar sorteos.', 409, 'needs_migration');
        throw e;
      }
    }
    if (action === 'assign') {
      const contact = normalize(typeof b.contact === 'string' ? b.contact : '');
      const bad = contactError(contact);
      if (!nums) return fail('Elige al menos un número.');
      if (bad) return fail(bad);
      return await rpc('admin_assign', { p_draw: draw, p_numbers: nums, p_name: strIn(b.name, 80) ?? '', p_contact: contact, p_country: countryOf(b.country), p_paid: b.paid === true, p_actor: actor });
    }
    if (action === 'mark_paid') {
      if (!nums) return fail('Elige al menos un número.');
      return await rpc('admin_mark_paid', { p_draw: draw, p_numbers: nums, p_actor: actor });
    }
    if (action === 'add_payment') {
      const n = intIn(b.number, 0, 99), amount = intIn(b.amount, 1, 100_000_000);
      if (n === null || !amount) return fail('Revisa el número y el valor del abono.');
      return await rpc('admin_add_payment', { p_draw: draw, p_number: n, p_amount: amount, p_actor: actor });
    }
    if (action === 'release') {
      if (!nums) return fail('Elige al menos un número.');
      return await rpc('admin_release', { p_draw: draw, p_numbers: nums, p_actor: actor, p_force: b.force === true });
    }
    if (action === 'extend') {
      const hours = intIn(b.hours, 0, 720);
      if (!nums || hours === null) return fail('Revisa los números y las horas.');
      return await rpc('admin_extend', { p_draw: draw, p_numbers: nums, p_hours: hours, p_actor: actor });
    }
    if (action === 'edit_customer') {
      const id = typeof b.reservation === 'string' && UUID.test(b.reservation) ? b.reservation : null;
      const contact = normalize(typeof b.contact === 'string' ? b.contact : '');
      const bad = contactError(contact);
      if (!id) return fail('Reserva inválida.');
      if (bad) return fail(bad);
      return await rpc('admin_update_reservation', { p_id: id, p_name: strIn(b.name, 80) ?? '', p_contact: contact, p_country: countryOf(b.country), p_actor: actor });
    }
    return fail('Acción desconocida.');
  } catch (e) {
    const err = dbError(e as { message?: string; details?: string });
    return fail(err.error, err.status, err.code);
  }
};
