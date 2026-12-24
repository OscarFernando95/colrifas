import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { env } from './env';

/**
 * Acceso a Supabase SOLO desde el servidor, con la clave secreta. Esa clave nunca llega al navegador:
 * el navegador habla con /api/numeros/*, y la base de datos tiene RLS cerrado para el público.
 */
let client: SupabaseClient | null = null;

export const dbConfigured = () => !!env('SUPABASE_URL') && !!env('SUPABASE_SERVICE_ROLE_KEY');

export function db(): SupabaseClient {
  if (!client) {
    // Tolera que la URL se pegue con /rest/v1 al final.
    const url = env('SUPABASE_URL').replace(/\/rest\/v1\/?$/, '').replace(/\/+$/, '');
    client = createClient(url, env('SUPABASE_SERVICE_ROLE_KEY'), {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return client;
}

/** Errores de las funciones SQL → mensaje para el cliente y código HTTP. */
const ERRORS: Record<string, [number, string]> = {
  draw_closed: [409, 'Este sorteo ya no está disponible.'],
  bad_token: [400, 'Recarga la página e inténtalo de nuevo.'],
  bad_number: [400, 'Número inválido.'],
  bad_selection: [400, 'Elige al menos un número.'],
  too_many: [400, 'Elegiste más números de los permitidos por reserva.'],
  too_many_pending: [409, 'Ya tienes muchos números reservados sin pagar. Paga o espera a que se liberen.'],
  hold_lost: [409, 'Se venció el tiempo de tu selección o alguien más tomó un número. Elígelos de nuevo.'],
  invalid_name: [400, 'Escribe tu nombre (mínimo 2 letras).'],
  invalid_country: [400, 'Indicativo de país inválido.'],
  // Panel del equipo
  not_available: [409, 'Alguno de esos números ya no está libre. Actualiza el tablero.'],
  not_reserved: [409, 'Alguno de esos números no está reservado (quizá ya se liberó). Actualiza el tablero.'],
  has_payments: [409, 'Esos números tienen pagos registrados.'],
  bad_amount: [400, 'El abono debe ser mayor a cero.'],
  bad_hours: [400, 'Horas inválidas.'],
  draw_not_found: [404, 'No se encontró el sorteo.'],
  reservation_not_found: [404, 'No se encontró la reserva.'],
  invalid_lottery_number: [400, 'El resultado de la lotería son 4 cifras, por ejemplo 4719.'],
  draw_not_started: [409, 'Un sorteo en borrador no se puede finalizar. Ábrelo primero.'],
  draw_finished: [409, 'Un sorteo finalizado no se puede eliminar: es parte del historial.'],
  draw_has_payments: [409, 'Este sorteo tiene pagos registrados (aunque se hayan liberado), así que no se puede eliminar.'],
};

/** La migración 0003 todavía no se ejecutó en Supabase (la función o la columna no existen). */
export const needsMigration = (e: { message?: string; code?: string } | null | undefined) =>
  !!e && (e.code === 'PGRST202' || e.code === 'PGRST205' || e.code === '42703' || e.code === '42P01' || /closes_at|admin_customer_stats|admin_draws_summary|draw_winners|payments/.test(e.message ?? ''));

export function dbError(e: { message?: string; details?: string } | null | undefined): { status: number; error: string; code: string } {
  const code = (e?.message ?? '').trim();
  if (code === 'invalid_contact') return { status: 400, error: e?.details || 'Revisa tu celular o @usuario.', code };
  const known = ERRORS[code];
  if (known) return { status: known[0], error: known[1], code };
  console.error('[db]', e?.message ?? e);
  return { status: 500, error: 'No se pudo completar. Inténtalo de nuevo en un momento.', code: 'unknown' };
}

/** Un sorteo como lo ve el público (sin datos de nadie). */
export interface PublicDraw {
  id: string; name: string; date: string; price: number;
  prizes: { last2: string; first2: string; middle2: string };
  holdMinutes: number; reservationHours: number; maxNumbers: number;
  /** false: las reservas sin pagar no vencen, solo las libera el equipo. Sin la migración 0008 todo vence, como siempre. */
  autoRelease: boolean;
  closesAt: string | null; teamPhone: string | null;
  /** Momento exacto del sorteo (ISO), o null si el equipo no le puso hora. */
  drawAt: string | null;
  /** true: se puede elegir números. false: la venta está cerrada pero el sorteo sigue en curso. */
  saleOpen: boolean;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

/** Lee sorteos de lo más completo a lo básico: si una migración aún no se ejecutó, se sigue sin esa parte. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function fetchDraws(filter: (q: any) => any): Promise<Row[]> {
  const base = 'id,name,draw_date,price_per_number,prize_last2,prize_first2,prize_middle2,hold_minutes,reservation_hours,max_numbers_per_reservation,status';
  let last: unknown = null;
  for (const cols of [`${base},auto_release,draw_time,closes_at,team_numbers(phone)`, `${base},draw_time,closes_at,team_numbers(phone)`, `${base},closes_at,team_numbers(phone)`, `${base},closes_at`, base]) {
    const { data, error } = await filter(db().from('draws').select(cols));
    if (!error) return (data ?? []) as Row[];
    last = error;
    if (!/closes_at|team_number|draw_time|auto_release/.test((error as { message?: string }).message ?? '')) break;
  }
  throw last;
}

const toPublic = (r: Row): PublicDraw => ({
  id: r.id, name: r.name, date: r.draw_date, price: r.price_per_number,
  prizes: { last2: r.prize_last2 ?? '', first2: r.prize_first2 ?? '', middle2: r.prize_middle2 ?? '' },
  holdMinutes: r.hold_minutes, reservationHours: r.reservation_hours, maxNumbers: r.max_numbers_per_reservation,
  autoRelease: r.auto_release !== false,
  closesAt: r.closes_at ?? null, teamPhone: r.team_numbers?.phone ?? null,
  // Fecha + hora de Colombia (UTC-5, sin horario de verano).
  drawAt: r.draw_time ? new Date(`${r.draw_date}T${String(r.draw_time).slice(0, 8)}-05:00`).toISOString() : null,
  // Abierto en la base de datos y sin haber pasado su hora de cierre automático.
  saleOpen: r.status === 'open' && !(r.closes_at && Date.parse(r.closes_at) <= Date.now()),
});

/** Los sorteos que el público ve: con la venta abierta o cerrada (en curso). Borradores y finalizados no. */
export async function publicDraws(): Promise<PublicDraw[]> {
  const rows = await fetchDraws((q) => q.in('status', ['open', 'closed']).order('draw_date', { ascending: true }).order('created_at', { ascending: true }));
  return rows.map(toPublic);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * El sorteo en el que el visitante quiere elegir o reservar, solo si tiene la venta abierta.
 * Sin id (navegadores que aún tienen la versión anterior de la página) se usa el único abierto, si hay uno solo.
 */
export async function saleDraw(id?: unknown): Promise<PublicDraw | null> {
  if (typeof id === 'string' && UUID.test(id)) {
    const [row] = await fetchDraws((q) => q.eq('id', id).eq('status', 'open'));
    const d = row ? toPublic(row) : null;
    return d?.saleOpen ? d : null;
  }
  const open = (await publicDraws()).filter((d) => d.saleOpen);
  return open.length === 1 ? open[0] : null;
}
