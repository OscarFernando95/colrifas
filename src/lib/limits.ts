/**
 * Freno por IP en memoria. En Vercel cada instancia tiene su propio contador, así que frena el abuso casual
 * pero no el deliberado; la protección de fondo está en la base de datos (máximos por reserva y por contacto).
 */
const buckets = new Map<string, number[]>();

/** true si esta IP ya superó `max` peticiones de `key` en la última `windowMs`. */
export function rateLimited(key: string, ip: string, max: number, windowMs: number): boolean {
  const id = `${key}:${ip}`;
  const now = Date.now();
  const hits = (buckets.get(id) ?? []).filter((t) => now - t < windowMs);
  if (hits.length >= max) {
    buckets.set(id, hits);
    return true;
  }
  hits.push(now);
  buckets.set(id, hits);
  if (buckets.size > 5000) for (const [k, v] of buckets) if (!v.some((t) => now - t < windowMs)) buckets.delete(k);
  return false;
}

export const clientIp = (request: Request, clientAddress?: string) =>
  clientAddress || request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'x';
