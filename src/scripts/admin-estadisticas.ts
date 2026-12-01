// Módulo "Estadísticas de clientes" del panel /admin. Lo carga admin.astro y lo usa public/admin.js (ver AdminModules).
// Responde: en un rango de fechas, ¿quiénes compran más, participan más, pagan a tiempo o se les vencen las reservas?
// Los cálculos vienen de la base de datos (admin_customer_stats); aquí solo se ordenan, filtran y muestran.
import { display, matchesSearch, whatsAppLink } from '../lib/contact';

interface Customer {
  contact_key: string; customer_name: string; contact: string; country_code: string;
  draws_reserved: number; draws_paid: number;
  numbers_reserved: number; numbers_paid: number; numbers_lost: number; numbers_pending: number; numbers_on_time: number;
  total_paid: number | string; avg_hours_to_pay: number | string | null; wins: number; first_at: string; last_at: string;
}
interface DrawRow { id: string; name: string; draw_date: string; status: string; price_per_number: number; reservation_hours: number; winning_number: string | null }
interface Detail {
  draws: DrawRow[];
  reservations: { id: string; code: string; draw_id: string; customer_name: string; contact: string; country_code: string; source: string; created_at: string; numbers: number[] }[];
  payments: { reservation_id: string; number: number; amount: number; paid_at: string; voided_at: string | null }[];
  numbers: { reservation_id: string; number: number; status: string; paid_amount: number }[];
  winners: { draw_id: string; prize_key: string; number: number; prize: string; holder_status: string }[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Kit = any;

/* Reglas de las etiquetas. Se ajustan aquí. */
const RULES = {
  frequentMinDraws: 3,        // "Frecuente": pagó en 3 sorteos o más…
  frequentMinShare: 0.5,      // …o en la mitad o más de los sorteos del rango (si hubo al menos 2)
  reliableRate: 0.9,          // "Cumplido": pagó el 90 % o más de lo que reservó…
  reliableMinNumbers: 3,      // …con al menos 3 números resueltos (pagados o perdidos)
  fastHours: 6,               // "Paga rápido": tarda 6 h o menos en promedio
  expiringLost: 2,            // "Se le vencen": 2 o más números perdidos…
  expiringRate: 0.6,          // …y paga menos del 60 %
};

const pad = (n: number) => String(n).padStart(2, '0');
const peso = (n: number) => '$' + Math.round(n).toLocaleString('es-CO');
const num = (v: number | string | null) => (v === null ? 0 : Number(v));
const whenDay = (iso: string) => new Intl.DateTimeFormat('es-CO', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'America/Bogota' }).format(new Date(iso));
const whenFull = (iso: string) => new Intl.DateTimeFormat('es-CO', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'America/Bogota' }).format(new Date(iso));
const hoursText = (h: number | null) => (h === null ? '—' : h < 1 ? `${Math.round(h * 60)} min` : h < 48 ? `${h.toFixed(1).replace('.0', '')} h` : `${(h / 24).toFixed(1).replace('.0', '')} días`);
const todayBogota = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Bogota' });
const addDays = (iso: string, d: number) => { const t = new Date(`${iso}T12:00:00Z`); t.setUTCDate(t.getUTCDate() + d); return t.toISOString().slice(0, 10); };

declare global { interface Window { AdminModules?: Record<string, (kit: Kit) => unknown> } }
window.AdminModules = { ...(window.AdminModules ?? {}), estadisticas: (kit: Kit) => build(kit) };

type Rank = 'compran' | 'numeros' | 'participan' | 'puntuales' | 'vencen';
const RANKS: { id: Rank; label: string; hint: string }[] = [
  { id: 'compran', label: 'Más compran', hint: 'Ordenados por el dinero pagado.' },
  { id: 'numeros', label: 'Más números', hint: 'Ordenados por la cantidad de números pagados.' },
  { id: 'participan', label: 'Más participan', hint: 'Ordenados por en cuántos sorteos pagaron al menos un número.' },
  { id: 'puntuales', label: 'Más puntuales', hint: 'Los que pagan casi todo lo que reservan y lo hacen rápido.' },
  { id: 'vencen', label: 'Se les vencen', hint: 'Reservan y no pagan: números que se perdieron sin cobrarse.' },
];

interface Module { view(): Promise<Node[]> }
let instance: Module | null = null;
function build(kit: Kit): Module {
  if (instance) return instance;
  const { h, api, say, go } = kit;

  let from = '', to = '';
  try { from = sessionStorage.getItem('st_from') ?? ''; to = sessionStorage.getItem('st_to') ?? ''; } catch { /* sin almacenamiento */ }
  if (!from && !to) { to = todayBogota(); from = addDays(to, -90); }
  let rank: Rank = 'compran';
  let search = '';
  let minNumbers = 3;
  let data: { draws: DrawRow[]; customers: Customer[] } | null = null;
  let root: HTMLElement | null = null;

  const query = (extra = '') => `/api/admin/estadisticas?from=${from}&to=${to}${extra}`;

  async function load() {
    try { sessionStorage.setItem('st_from', from); sessionStorage.setItem('st_to', to); } catch { /* sin almacenamiento */ }
    data = await api(query());
  }

  /* ---------- Derivados de un cliente ---------- */
  const rate = (c: Customer) => { const d = c.numbers_paid + c.numbers_lost; return d > 0 ? c.numbers_paid / d : null; };
  const avg = (c: Customer) => (c.avg_hours_to_pay === null ? null : num(c.avg_hours_to_pay));
  function tags(c: Customer): { text: string; cls: string }[] {
    const out: { text: string; cls: string }[] = [];
    const nd = data!.draws.length, r = rate(c), a = avg(c);
    if (c.draws_paid >= RULES.frequentMinDraws || (nd >= 2 && c.draws_paid / nd >= RULES.frequentMinShare)) out.push({ text: 'Frecuente', cls: 'ok' });
    if (r !== null && r >= RULES.reliableRate && c.numbers_paid + c.numbers_lost >= RULES.reliableMinNumbers) out.push({ text: 'Cumplido', cls: 'ok' });
    if (a !== null && a <= RULES.fastHours && c.numbers_paid >= 3) out.push({ text: 'Paga rápido', cls: 'ok' });
    if (c.numbers_lost >= RULES.expiringLost && r !== null && r < RULES.expiringRate) out.push({ text: 'Se le vencen', cls: 'bad' });
    if (c.wins > 0) out.push({ text: `Ganó ${c.wins}`, cls: 'done' });
    return out;
  }

  /** Ordena y filtra según el ranking elegido. `metric` es lo que se grafica en la barra. */
  function ranked(): { c: Customer; metric: number; label: string }[] {
    const q = search.trim();
    let rows = data!.customers.filter((c) => !q || c.customer_name.toLowerCase().includes(q.toLowerCase()) || matchesSearch(c.contact, q));
    if (rank === 'puntuales') rows = rows.filter((c) => c.numbers_paid + c.numbers_lost >= minNumbers && rate(c) !== null);
    if (rank === 'vencen') rows = rows.filter((c) => c.numbers_lost > 0);
    const by: Record<Rank, (a: Customer, b: Customer) => number> = {
      compran: (a, b) => num(b.total_paid) - num(a.total_paid) || b.numbers_paid - a.numbers_paid,
      numeros: (a, b) => b.numbers_paid - a.numbers_paid || num(b.total_paid) - num(a.total_paid),
      participan: (a, b) => b.draws_paid - a.draws_paid || num(b.total_paid) - num(a.total_paid),
      puntuales: (a, b) => (rate(b)! - rate(a)!) || ((avg(a) ?? 1e9) - (avg(b) ?? 1e9)) || b.numbers_paid - a.numbers_paid,
      vencen: (a, b) => b.numbers_lost - a.numbers_lost || (rate(a) ?? 1) - (rate(b) ?? 1),
    };
    const m: Record<Rank, (c: Customer) => [number, string]> = {
      compran: (c) => [num(c.total_paid), peso(num(c.total_paid))],
      numeros: (c) => [c.numbers_paid, `${c.numbers_paid} números`],
      participan: (c) => [c.draws_paid, `${c.draws_paid} sorteos`],
      puntuales: (c) => [rate(c) ?? 0, `${Math.round((rate(c) ?? 0) * 100)} %`],
      vencen: (c) => [c.numbers_lost, `${c.numbers_lost} perdidos`],
    };
    return rows.sort(by[rank]).map((c) => { const [metric, label] = m[rank](c); return { c, metric, label }; });
  }

  /* ---------- Piezas ---------- */
  const btn = (label: string, onclick: () => void, cls = '') => h('button', { type: 'button', class: cls, onclick }, label);
  const chip = (t: { text: string; cls: string }) => h('span', { class: `adm-badge ${t.cls}` }, t.text);

  function controls() {
    const f = h('input', { type: 'date', value: from, max: todayBogota() });
    const t = h('input', { type: 'date', value: to });
    const apply = (a: string, b: string) => { from = a; to = b; void reload(); };
    const today = todayBogota();
    const monthStart = `${today.slice(0, 8)}01`;
    const prevEnd = addDays(monthStart, -1), prevStart = `${prevEnd.slice(0, 8)}01`;
    const presets: [string, () => void][] = [
      ['Este mes', () => apply(monthStart, today)],
      ['Mes pasado', () => apply(prevStart, prevEnd)],
      ['Últimos 30 días', () => apply(addDays(today, -30), today)],
      ['Últimos 90 días', () => apply(addDays(today, -90), today)],
      ['Este año', () => apply(`${today.slice(0, 4)}-01-01`, today)],
      ['Todo', () => apply('', '')],
    ];
    return h('div', { class: 'card' },
      h('h2', {}, 'Rango de fechas'),
      h('p', { class: 'hint' }, 'Se cuentan los sorteos cuya fecha cae dentro del rango, sin importar cuándo se reservó o se pagó.'),
      h('div', { class: 'row' }, h('label', {}, 'Desde', f), h('label', {}, 'Hasta', t)),
      h('div', { class: 'actions wrap' },
        btn('Ver estadísticas', () => { from = f.value; to = t.value; void reload(); }, 'primary'),
        ...presets.map(([l, fn]) => btn(l, fn, 'small'))));
  }

  function kpis() {
    const cs = data!.customers;
    const money = cs.reduce((a, c) => a + num(c.total_paid), 0);
    const paid = cs.reduce((a, c) => a + c.numbers_paid, 0);
    const lost = cs.reduce((a, c) => a + c.numbers_lost, 0);
    const rt = paid + lost > 0 ? Math.round((paid / (paid + lost)) * 100) : null;
    const done = data!.draws.filter((d) => d.status === 'finished').length;
    const stat = (v: string, l: string, cls = '') => h('div', { class: `adm-stat ${cls}` }, h('b', {}, v), h('span', {}, l));
    return h('div', { class: 'adm-stats six' },
      stat(String(data!.draws.length), done === data!.draws.length ? 'sorteos' : `sorteos (${done} finalizados)`),
      stat(String(cs.length), 'clientes distintos'),
      stat(peso(money), 'recaudado', 'ok'),
      stat(String(paid), 'números pagados', 'ok'),
      stat(cs.length ? peso(money / cs.length) : '—', 'por cliente (promedio)'),
      stat(rt === null ? '—' : `${rt} %`, 'pagan lo que reservan', rt !== null && rt < 70 ? 'warn' : 'ok'));
  }

  function buildRows(): Node[] {
    const rows = ranked();
    const max = Math.max(1, ...rows.map((r) => r.metric));
    return rows.length
      ? rows.map(({ c, metric, label }, i) => {
          const r = rate(c);
          return h('tr', { class: 'st-row', tabIndex: 0, onclick: () => detail(c), onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') detail(c); } },
            h('td', { class: 'st-pos' }, String(i + 1)),
            h('td', {}, h('b', {}, c.customer_name), h('small', {}, display(c.contact, c.country_code)), h('div', { class: 'st-tags' }, tags(c).map(chip))),
            h('td', { class: 'st-metric' }, h('b', {}, label), h('div', { class: 'st-bar' }, h('i', { style: `width:${Math.max(3, Math.round((metric / max) * 100))}%` }))),
            h('td', {}, `${c.draws_paid} de ${c.draws_reserved}`),
            h('td', {}, `${c.numbers_paid} de ${c.numbers_reserved}`, c.numbers_pending ? h('small', {}, `${c.numbers_pending} pendientes`) : null),
            h('td', {}, peso(num(c.total_paid))),
            h('td', { class: r !== null && r < RULES.expiringRate ? 'st-bad' : '' }, r === null ? '—' : `${Math.round(r * 100)} %`),
            h('td', {}, hoursText(avg(c))));
        })
      : [h('tr', {}, h('td', { colSpan: 8, class: 'st-empty' }, 'No hay clientes con ese criterio en este rango.'))];
  }

  function table() {
    const info = RANKS.find((r) => r.id === rank)!;
    const body = buildRows();
    return [
      h('div', { class: 'adm-tabs' }, RANKS.map((r) => h('button', { type: 'button', class: `adm-tab${rank === r.id ? ' on' : ''}`, onclick: () => { rank = r.id; paint(); } }, r.label))),
      h('p', { class: 'hint' }, info.hint),
      h('div', { class: 'adm-filters st-filters' },
        (() => { const s = h('input', { type: 'search', placeholder: 'Buscar por nombre, celular o @usuario', value: search }); s.addEventListener('input', () => { search = s.value; fillTable(); }); return s; })(),
        rank === 'puntuales'
          ? (() => { const m = h('input', { type: 'number', min: 1, max: 50, value: String(minNumbers), 'aria-label': 'Mínimo de números' }); m.addEventListener('change', () => { minNumbers = Math.max(1, Math.min(50, Number(m.value) || 1)); fillTable(); }); return h('label', { class: 'st-min' }, 'Mínimo de números reservados', m); })()
          : btn('Descargar CSV', exportCsv, 'small')),
      h('div', { class: 'st-wrap' },
        h('table', { class: 'st-table' },
          h('thead', {}, h('tr', {}, ...['#', 'Cliente', RANKS.find((r) => r.id === rank)!.label, 'Sorteos pagados', 'Números pagados', 'Total pagado', 'Cumple', 'Tarda en pagar'].map((t) => h('th', {}, t)))),
          h('tbody', { 'data-st-body': '' }, body))),
      rank === 'puntuales' ? h('div', { class: 'actions' }, btn('Descargar CSV', exportCsv, 'small')) : null,
      h('p', { class: 'hint st-note' }, `Etiquetas: Frecuente (pagó en ${RULES.frequentMinDraws}+ sorteos o en la mitad o más del rango) · Cumplido (paga ${Math.round(RULES.reliableRate * 100)} %+ de lo que reserva) · Paga rápido (promedio de ${RULES.fastHours} h o menos) · Se le vencen (${RULES.expiringLost}+ números perdidos y menos de ${Math.round(RULES.expiringRate * 100)} % pagado). "Cumple" = pagados ÷ (pagados + perdidos); los pendientes de sorteos abiertos no cuentan. Un mismo celular escrito distinto es el mismo cliente; un celular y un @usuario de la misma persona cuentan como clientes distintos.`),
    ];
  }

  /** Solo vuelve a pintar las filas (así escribir en el buscador no pierde el cursor). */
  function fillTable() {
    root?.querySelector('[data-st-body]')?.replaceChildren(...buildRows());
  }

  function paint() {
    if (!root) return;
    if (!data) return;
    root.replaceChildren(controls(), kpis(), h('div', { class: 'card adm-body' }, table()));
  }

  /* ---------- Descarga ---------- */
  function exportCsv() {
    const rows = ranked();
    const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const head = ['Nombre', 'Contacto', 'Sorteos reservados', 'Sorteos pagados', 'Números reservados', 'Números pagados', 'Números perdidos', 'Números pendientes', 'Total pagado', 'Cumplimiento %', 'Horas promedio para pagar', 'Premios ganados', 'Primera reserva', 'Última reserva'];
    const lines = rows.map(({ c }) => [c.customer_name, display(c.contact, c.country_code), c.draws_reserved, c.draws_paid, c.numbers_reserved, c.numbers_paid, c.numbers_lost, c.numbers_pending, num(c.total_paid),
      rate(c) === null ? '' : Math.round(rate(c)! * 100), avg(c) ?? '', c.wins, c.first_at.slice(0, 10), c.last_at.slice(0, 10)].map(esc).join(','));
    const blob = new Blob(['﻿' + [head.map(esc).join(','), ...lines].join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = h('a', { href: URL.createObjectURL(blob), download: `clientes-${from || 'inicio'}_${to || 'hoy'}.csv` }) as HTMLAnchorElement;
    document.body.append(a); a.click(); a.remove();
    say(`Descargado: ${rows.length} clientes.`);
  }

  /* ---------- Detalle de un cliente ---------- */
  async function detail(c: Customer) {
    const dlg = h('dialog', { class: 'adm-dlg wide' }) as HTMLDialogElement;
    dlg.addEventListener('close', () => dlg.remove());
    dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
    document.body.append(dlg);
    const head = [
      h('button', { class: 'adm-x', type: 'button', 'aria-label': 'Cerrar', onclick: () => dlg.close() }, '×'),
      h('h2', {}, c.customer_name),
      h('p', { class: 'hint' }, `${display(c.contact, c.country_code)} · cliente desde ${whenDay(c.first_at)} · última reserva ${whenDay(c.last_at)}`),
      h('div', { class: 'st-tags' }, tags(c).map(chip)),
      h('div', { class: 'adm-sum' },
        h('span', {}, `Pagó ${peso(num(c.total_paid))}`), h('span', {}, `${c.numbers_paid} de ${c.numbers_reserved} números`),
        h('span', {}, `${c.draws_paid} sorteos`), h('span', {}, `Tarda ${hoursText(avg(c))}`),
        h('span', {}, `${c.numbers_on_time} dentro del plazo`)),
    ];
    dlg.replaceChildren(...head, h('p', { class: 'hint' }, 'Cargando historial…'));
    dlg.showModal();
    try {
      const d: Detail = await api(query(`&customer=${encodeURIComponent(c.contact_key)}`));
      const draws = new Map(d.draws.map((x) => [x.id, x]));
      const items = d.reservations.map((r) => {
        const dr = draws.get(r.draw_id)!;
        const live = new Map(d.numbers.filter((n) => n.reservation_id === r.id).map((n) => [n.number, n]));
        const pays = d.payments.filter((p) => p.reservation_id === r.id && !p.voided_at);
        const chips = [...r.numbers].sort((a, b) => a - b).map((n) => {
          const mine = pays.filter((p) => p.number === n);
          const paid = mine.reduce((a, p) => a + p.amount, 0);
          if (paid >= dr.price_per_number) {
            const at = mine.map((p) => p.paid_at).sort().at(-1)!;
            const hrs = (Date.parse(at) - Date.parse(r.created_at)) / 3_600_000;
            return h('span', { class: `adm-chip paid`, title: `Pagó ${whenFull(at)}` }, `${pad(n)} · ${hoursText(hrs)}`);
          }
          const now = live.get(n);
          return now && now.status === 'reserved' && (dr.status === 'open' || dr.status === 'closed')
            ? h('span', { class: 'adm-chip reserved', title: 'Aún puede pagar' }, `${pad(n)} · pendiente`)
            : h('span', { class: 'adm-chip lost', title: 'No se pagó' }, `${pad(n)} · perdido`);
        });
        const wins = d.winners.filter((w) => w.draw_id === r.draw_id && r.numbers.includes(w.number));
        return h('article', { class: 'adm-res' },
          h('div', { class: 'adm-res-top' }, h('span', { class: 'adm-code' }, r.code), h('div', { class: 'adm-who' }, h('b', {}, dr.name), h('span', {}, `${dr.draw_date} · reservó ${whenFull(r.created_at)}${r.source === 'admin' ? ' · asignada por el equipo' : ''}`))),
          h('div', { class: 'adm-chips' }, chips),
          wins.length ? h('p', { class: 'adm-win-note' }, wins.map((w) => `★ Ganó ${pad(w.number)} · ${w.prize}`).join('  ')) : null);
      });
      dlg.replaceChildren(...head,
        h('h3', {}, 'Historial'),
        items.length ? h('div', { class: 'adm-list' }, items) : h('p', { class: 'hint' }, 'Sin reservas en este rango.'),
        h('div', { class: 'actions wrap' },
          h('a', { class: 'adm-link wa', href: whatsAppLink(c.contact, c.country_code, `Hola ${c.customer_name.split(' ')[0]} 👋`), target: '_blank', rel: 'noopener noreferrer' }, 'Escribir por WhatsApp'),
          btn('Cerrar', () => dlg.close())));
    } catch (e) {
      dlg.replaceChildren(...head, h('p', { class: 'adm-err' }, (e as Error).message), h('div', { class: 'actions' }, btn('Cerrar', () => dlg.close())));
    }
  }

  async function reload() {
    if (from && to && from > to) { say('La fecha inicial no puede ser posterior a la final.', false); return; }
    root?.replaceChildren(controls(), h('p', { class: 'hint' }, 'Calculando…'));
    try { await load(); paint(); }
    catch (e) {
      const err = e as Error & { code?: string };
      root?.replaceChildren(controls(), h('div', { class: err.code === 'needs_migration' ? 'card' : 'adm-err' },
        err.code === 'needs_migration'
          ? [h('h2', {}, 'Falta un paso en Supabase'), h('p', { class: 'hint' }, 'Abre el archivo supabase/migrations/0003_finalizar_y_estadisticas.sql, cópialo en el SQL Editor de Supabase y ejecútalo. Después recarga esta página.')]
          : err.message));
    }
  }

  instance = {
    async view(): Promise<Node[]> {
      root = h('div');
      void reload();
      return [kit.back('#'), h('h2', { style: 'margin:0 0 12px' }, 'Estadísticas de clientes'), root];
    },
  };
  void go;
  return instance;
}
