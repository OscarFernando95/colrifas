/**
 * Aviso al equipo por Telegram de cada reserva hecha en la web, con un botón para escribirle al cliente.
 * Sin TELEGRAM_BOT_TOKEN y TELEGRAM_CHAT_ID no hace nada. Nunca lanza errores: la reserva del cliente no depende de esto.
 */
import { DEFAULT_COUNTRY, canonical, cobroMessage, copFormat, display, isUsername, whatsAppLink } from './contact';
import { env } from './env';

export interface ReservationNotice { code: string; name: string; contact: string; numbers: number[]; total: number; drawName: string }

export async function notifyReservation(r: ReservationNotice): Promise<void> {
  const token = env('TELEGRAM_BOT_TOKEN'), chat = env('TELEGRAM_CHAT_ID');
  if (!token || !chat) return;

  const numbers = r.numbers.map((n) => String(n).padStart(2, '0')).join(', ');
  // Sin formato (parse_mode): así un nombre con símbolos raros no puede romper el mensaje.
  const text = [
    `🎫 Nueva reserva ${r.code}`,
    `${r.name} · ${display(isUsername(r.contact) ? r.contact : canonical(r.contact))}`,
    `${r.numbers.length === 1 ? 'Número' : 'Números'}: ${numbers} · ${copFormat(r.total)}`,
    r.drawName,
  ].join('\n');
  const url = whatsAppLink(r.contact, DEFAULT_COUNTRY, cobroMessage({ drawName: r.drawName, numbers: r.numbers, total: r.total }));

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text, reply_markup: { inline_keyboard: [[{ text: 'Escribirle por WhatsApp', url }]] } }),
      signal: AbortSignal.timeout(3000), // si Telegram se demora, el cliente no se queda esperando
    });
    if (!res.ok) console.error('[telegram] respondió', res.status);
  } catch (e) {
    console.error('[telegram] no se pudo avisar:', (e as Error).name); // solo el tipo: la dirección lleva la clave del bot
  }
}
