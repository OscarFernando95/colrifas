/**
 * Contacto del cliente: celular o usuario de WhatsApp (@usuario).
 * Espejo de ContactId.kt de la app Android y de las funciones contact_* de la base de datos
 * (supabase/migrations/0001_numeros.sql). La base de datos es la que decide; esto sirve para validar
 * al instante en los formularios y para armar los links de WhatsApp. Si cambia una regla, cámbiala en los tres.
 */

const BLOCKED_TLDS = new Set([
  'com', 'net', 'org', 'io', 'co', 'info', 'biz', 'app', 'xyz', 'me', 'tv', 'gov', 'edu', 'dev',
  'online', 'site', 'store', 'shop', 'tech', 'link', 'click', 'live', 'news',
]);

export const DEFAULT_COUNTRY = '57';

export const isUsername = (v: string | null | undefined) => (v ?? '').trimStart().startsWith('@');

/** El usuario sin el '@' inicial. */
export const handleOf = (v: string) => v.trim().replace(/^@/, '').trim();

/** Todo lo que no se ve y se cuela al copiar y pegar: controles, marcas de formato y caracteres "ignorables". */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/**
 * Como lo escribió el cliente, ya limpio: las variantes "de ancho completo" (＠ａ１) y los espacios raros pasan a su
 * forma normal (NFKC) y se quitan los caracteres invisibles. Si trae letras es un usuario: se le pone el '@' si falta y
 * va en minúsculas, sin espacios. Si son solo números es un celular y se le quitan los espacios.
 * La base de datos recibe ya el valor limpio.
 */
export const normalize = (v: string) => {
  const t = v.normalize('NFKC').replace(INVISIBLE, '').trim();
  if (isUsername(t) || /[a-z]/i.test(t)) return '@' + handleOf(t).toLowerCase().replace(/\s+/g, '');
  return t.replace(/\s+/g, '');
};

/** Motivo del error, o null si es válido. */
export function contactError(v: string): string | null {
  const t = v.trim();
  if (!t) return 'Ingresa un celular o @usuario';
  if (isUsername(t)) {
    const h = handleOf(t);
    if (h.length < 3 || h.length > 35) return 'El usuario debe tener entre 3 y 35 caracteres';
    if (!/^[a-z0-9._]+$/.test(h)) return 'Solo minúsculas (a-z), números, puntos y guiones bajos';
    if (h.startsWith('www.')) return 'El usuario no puede empezar con "www."';
    if (h.includes('.') && BLOCKED_TLDS.has(h.slice(h.lastIndexOf('.') + 1))) return 'El usuario no puede terminar en un dominio (.com, .net, ...)';
    if (!/[a-z]/.test(h)) return 'El usuario debe incluir al menos una letra';
    return null;
  }
  const digits = t.replace(/\D/g, '').length;
  return digits < 7 || digits > 15 ? 'Número de celular inválido' : null;
}

/** Forma canónica para saber si dos contactos son el mismo cliente. */
export function canonical(v: string | null | undefined): string {
  const t = (v ?? '').trim();
  if (!t) return '';
  if (isUsername(t)) return '@' + handleOf(t).toLowerCase();
  // 300 123 4567, +57 300 123 4567 y 573001234567 son la misma persona (igual que en la base de datos).
  const d = t.replace(/\D/g, '');
  return d.length === 12 && d.startsWith('57') ? d.slice(2) : d;
}

export const sameContact = (a: string | null | undefined, b: string | null | undefined) => {
  const ca = canonical(a);
  return ca !== '' && ca === canonical(b);
};

/** Llave para juntar las reservas de un mismo cliente: el @usuario, o el celular con su indicativo. */
export const clientKey = (contact: string, country = DEFAULT_COUNTRY) =>
  isUsername(contact) || country === DEFAULT_COUNTRY ? canonical(contact) : `${country}:${canonical(contact)}`;

/** Búsqueda tolerante: celular o @usuario, con o sin '@', sin importar mayúsculas ni espacios. */
export function matchesSearch(stored: string | null | undefined, query: string): boolean {
  const q = query.trim();
  if (!q) return true;
  const s = (stored ?? '').trim();
  if (!s) return false;
  if (isUsername(s)) return handleOf(s).toLowerCase().includes(handleOf(q).toLowerCase()) || s.toLowerCase().includes(q.toLowerCase());
  const qd = q.replace(/\D/g, '');
  if (qd) return s.replace(/\D/g, '').includes(qd);
  return s.replace(/ /g, '').toLowerCase().includes(q.replace(/ /g, '').toLowerCase());
}

/** Para mostrar en pantalla y mensajes. */
export function display(contact: string | null | undefined, country = DEFAULT_COUNTRY): string {
  const v = (contact ?? '').trim();
  if (!v) return '---';
  return isUsername(v) ? '@' + handleOf(v) : `+${country} ${v}`;
}

/** Quita los emojis y deja el resto del texto ordenado (sin espacios sobrantes donde estaban). */
export const withoutEmoji = (s: string) =>
  s.replace(/[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\uFE0F\u200D]/gu, '')
    .replace(/[ \t]+([,.;:!?])/g, '$1').replace(/^[ \t]+/gm, '').replace(/[ \t]{2,}/g, ' ');

/**
 * Link para escribirle al cliente (en el computador abre WhatsApp Web o la app de escritorio).
 *  - Celular  → https://api.whatsapp.com/send?phone=<indicativo><número>&text=...
 *  - @usuario → https://wa.me/<usuario>?text=...
 */
export function whatsAppLink(contact: string, country: string, message: string): string {
  // wa.me redirige cambiando cada emoji por "�" (comprobado); api.whatsapp.com/send los conserva. A un @usuario solo se
  // le puede escribir por wa.me, así que ahí el mensaje va sin emojis (las tildes, el → y el · sí llegan bien).
  if (isUsername(contact)) return `https://wa.me/${handleOf(contact)}?text=${encodeURIComponent(withoutEmoji(message))}`;
  const text = encodeURIComponent(message);
  const clean = contact.replace(/[^0-9+]/g, '');
  const phone = clean.startsWith('+') ? clean.slice(1) : clean.startsWith(country) ? clean : `${country}${clean}`;
  return `https://api.whatsapp.com/send?phone=${phone}&text=${text}`;
}

const cop = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 });
export const copFormat = (n: number) => cop.format(n);

/** Aviso a quien ganó un premio. */
export function ganadorMessage(o: { drawName: string; number: number; prize: string; label: string }): string {
  return (
    `¡Felicitaciones! 🎉🥳\n\n` +
    `Tu número *${String(o.number).padStart(2, '0')}* ganó *${o.prize}* (${o.label}) en el sorteo ${o.drawName} de COLRIFAS.\n\n` +
    `Para entregarte el premio, ¿me confirmas por aquí los datos para la transferencia? 🙌`
  );
}

/** Aviso al cliente cuando el equipo confirma su pago. */
export function pagoMessage(o: { drawName: string; numbers: number[] }): string {
  const nums = [...new Set(o.numbers)].sort((a, b) => a - b).map((n) => String(n).padStart(2, '0')).join(', ');
  return (
    `Hola 👋, recibimos tu pago ✅\n\n` +
    `🎫 *Tus números:* ${nums}\n` +
    `📋 *Sorteo:* ${o.drawName}\n\n` +
    `Ya quedaron confirmados. ¡Gracias por participar en COLRIFAS! 🙌✨`
  );
}

/** Mensaje de cobro: el mismo texto que envía la app Android. `total` es lo que falta por pagar; `abonos`, lo ya abonado. */
export function cobroMessage(o: { company?: string; drawName: string; numbers: number[]; total: number; abonos?: number }): string {
  const nums = [...new Set(o.numbers)].sort((a, b) => a - b).map((n) => String(n).padStart(2, '0')).join(', ');
  const abonos = o.abonos ?? 0;
  const balance =
    abonos > 0
      ? `💰 *Total de los números:* ${copFormat(o.total + abonos)}\n` +
        `📉 *Abonos aplicados:* ${copFormat(abonos)}\n` +
        `💵 *Saldo pendiente a pagar:* ${copFormat(o.total)}\n\n`
      : `💰 *Total a pagar:* ${copFormat(o.total)}\n\n`;
  return (
    `Hola 👋, te hablo de ${o.company ?? 'COLRIFAS'} \n Para recordarte y confirmar el pago de tus números reservados:\n\n` +
    `🎫 *Tus números:* ${nums}\n` +
    `📋 *Sorteo:* ${o.drawName}\n` +
    balance +
    `👉 QUÉ HACER: \nTransfiere → Captura → Envía comprobante al grupo\n\n` +
    `¡Gracias por participar en COLRIFAS! 🙌✨`
  );
}
