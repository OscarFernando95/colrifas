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

/** El sorteo abierto (por ahora solo puede haber uno). Si ya pasó su hora de cierre automático, no se ofrece. */
export async function openDraw() {
  const cols = 'id,name,draw_date,price_per_number,prize_last2,prize_first2,prize_middle2,hold_minutes,reservation_hours,max_numbers_per_reservation';
  const pick = (c: string) => db().from('draws').select(c).eq('status', 'open').limit(1).maybeSingle();
  // De lo más completo a lo básico: si una migración aún no se ejecutó, se sigue sin esa parte.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let res = (await pick(cols + ',closes_at,team_numbers(phone)')) as { data: any; error: any };
  if (res.error && /team_number/.test(res.error.message ?? '')) res = (await pick(cols + ',closes_at')) as typeof res;
  if (res.error && /closes_at/.test(res.error.message ?? '')) res = (await pick(cols)) as typeof res;
  const { data, error } = res;
  if (error) throw error;
  if (data?.closes_at && Date.parse(data.closes_at) <= Date.now()) return null;
  if (!data) return null;
  return { ...data, teamPhone: (data.team_numbers?.phone ?? null) as string | null };
}
