// Módulo "Números y reservas" del panel /admin. Lo carga admin.astro y lo usa public/admin.js (ver AdminModules).
// Muestra el tablero 00–99, las reservas y el historial, y le da al equipo las acciones: asignar, pagar, abonar,
// extender, liberar, corregir datos del cliente y escribirle por WhatsApp. Las reglas viven en la base de datos.
import { renderBoardImage } from './board-image';
import { fmtDate } from '../lib/format';
import { clientKey, cobroMessage, contactError, display, ganadorMessage, isUsername, handleOf, matchesSearch, normalize, pagoMessage, whatsAppLink } from '../lib/contact';

type Status = 'available' | 'held' | 'reserved' | 'paid';
interface Num { number: number; status: Status; reservation_id: string | null; paid_amount: number; expires_at: string | null }
interface Res { id: string; code: string; customer_name: string; contact: string; contact_key: string; country_code: string; source: 'web' | 'admin'; created_at: string }
interface Draw {
  id: string; name: string; draw_date: string; price_per_number: number; status: 'draft' | 'open' | 'closed' | 'finished';
  team_number_id?: string | null; closes_at?: string | null; draw_time?: string | null; finished_at?: string | null; winning_number?: string | null;
  final_board?: Record<string, { status: Status; paid: number; res: string | null; code: string | null; name: string | null; contact: string | null; country: string | null; key: string | null }> | null;
  prize_last2: string | null; prize_first2: string | null; prize_middle2: string | null;
  hold_minutes: number; reservation_hours: number; max_numbers_per_reservation: number; max_unpaid_per_contact: number;
  /** Migración 0008. Ausente = aún no se ejecutó (todo vence, como siempre). */
  auto_release?: boolean;
}
interface Audit { id: number; at: string; actor: string; action: string; numbers: number[] | null; reservation_id: string | null; detail: any }
interface Winner { draw_id: string; prize_key: 'last2' | 'first2' | 'middle2'; number: number; prize: string; reservation_id: string | null; customer_name: string | null; contact: string | null; country_code: string | null; contact_key: string | null; holder_status: 'paid' | 'reserved' | 'free' }
interface Summary { draw_id: string; collected: number; customers: number; numbers_paid: number; numbers_reserved: number }
interface TeamNumber { id: string; label: string; phone: string }
interface Data { now: string; migrated: boolean; teamNumbers: TeamNumber[] | null; draws: Draw[]; draw: Draw | null; numbers: Num[]; reservations: Res[]; audit: Audit[]; winners: Winner[]; summary: Summary[] }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Kit = any;

const pad = (n: number) => String(n).padStart(2, '0');
const peso = (n: number) => '$' + Math.round(n).toLocaleString('es-CO');
const list = (nums: number[]) => [...nums].sort((a, b) => a - b).map(pad).join(', ');
/** "22:00:00" → "10:00 p. m." */
const hourLabel = (t: string) => new Intl.DateTimeFormat('es-CO', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).format(new Date(`1970-01-01T${t.slice(0, 5)}:00Z`));
const drawWhen = (d: { draw_date: string; draw_time?: string | null }) => (d.draw_time ? `${d.draw_date} · ${hourLabel(d.draw_time)}` : d.draw_date);
const when = (iso: string) => new Intl.DateTimeFormat('es-CO', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'America/Bogota' }).format(new Date(iso));
const STATUS_LABEL = { draft: 'Borrador · no se ve en la web', open: 'Venta abierta', closed: 'Venta cerrada', finished: 'Finalizado' } as const;
const PRIZE_ORDER = ['last2', 'first2', 'middle2'] as const;
const PRIZE_NAME = { last2: 'Dos últimas cifras', first2: 'Dos primeras cifras', middle2: 'Dos del medio' } as const;
/** Las dos cifras ganadoras de cada premio, según las 4 de la lotería. */
const pairFor = (lottery: string, k: (typeof PRIZE_ORDER)[number]) => Number({ last2: lottery.slice(2), first2: lottery.slice(0, 2), middle2: lottery.slice(1, 3) }[k]);
const money = (v: string) => (/^\d+$/.test(v) ? '$' + Number(v).toLocaleString('es-CO') : v);
/** Para publicar: el celular lo enmascara el servidor; el @usuario se enmascara aquí. */
const publicWinner = (contact: string | null) => (!contact ? '' : isUsername(contact) ? `@${handleOf(contact).slice(0, 2)}•••` : contact);
const ACTION_LABEL: Record<string, string> = {
  reservar: 'Reserva desde la web', asignar: 'Asignó números', pagar: 'Marcó pagado', abono: 'Registró un abono',
  eliminar_sorteo: 'Eliminó un sorteo', finalizar: 'Finalizó el sorteo', corregir_resultado: 'Corrigió el resultado de la lotería',
  liberar: 'Liberó números', extender: 'Cambió el vencimiento', reserva_expirada: 'Reserva vencida (se liberó sola)', vencimiento_auto: 'Cambió el vencimiento automático del sorteo', editar_cliente: 'Corrigió datos del cliente',
};

declare global { interface Window { AdminModules?: Record<string, (kit: Kit) => unknown> } }
window.AdminModules = { ...(window.AdminModules ?? {}), numeros: (kit: Kit) => createModule(kit) };

let singleton: ReturnType<typeof build> | null = null;
function createModule(kit: Kit) { return (singleton ??= build(kit)); }

function build(kit: Kit) {
  const { h, api, say, go } = kit;

  let data: Data | null = null;
  let offset = 0; // hora del servidor − hora de este equipo
  let drawId = '';
  try { drawId = sessionStorage.getItem('adm_draw') ?? ''; } catch { /* sin almacenamiento */ }
  let tab: 'lista' | 'tablero' | 'reservas' | 'historial' = 'lista';
  let filter: 'pendientes' | 'pagadas' | 'liberadas' | 'todas' = 'pendientes';
  let search = '';
  let query = ''; // lo escrito en el buscador de clientes (se conserva si el panel se vuelve a dibujar)
  let selectMode = false;
  const picked = new Set<number>();
  let content: HTMLElement | null = null;
  let pollTimer = 0;

  const nowMs = () => Date.now() + offset;
  // Al tocar una notificación se abre el sorteo de esa reserva (ver admin-avisos.ts).
  window.addEventListener('adm:sorteo', (e) => { drawId = (e as CustomEvent<string>).detail; });

  /* ---------- Datos ---------- */
  async function load() {
    const d: Data = await api('/api/admin/numeros' + (drawId ? `?draw=${drawId}` : ''));
    offset = Date.parse(d.now) - Date.now();
    data = d;
    drawId = d.draw?.id ?? '';
    try { sessionStorage.setItem('adm_draw', drawId); } catch { /* sin almacenamiento */ }
  }
  const act = (action: string, extra: Record<string, unknown> = {}) => api('/api/admin/numeros', { action, draw: data!.draw!.id, ...extra });
  const refresh = async () => { await load(); paint(); };

  /* ---------- Derivados ---------- */
  const price = () => data!.draw!.price_per_number;
  const byNum = (n: number) => data!.numbers.find((x) => x.number === n)!;
  const resOf = (id: string | null) => (id ? data!.reservations.find((r) => r.id === id) : undefined);
  const numsOfRes = (id: string) => data!.numbers.filter((n) => n.reservation_id === id);
  const balanceOf = (nums: Num[]) => nums.reduce((s, n) => s + Math.max(0, price() - n.paid_amount), 0);
  const paidOf = (nums: Num[]) => nums.reduce((s, n) => s + n.paid_amount, 0);
  const keyOf = (r: Res) => clientKey(r.contact, r.country_code);
  /** Todas las reservas del mismo cliente en este sorteo (las más recientes primero, como llegan). */
  const sameClient = (r: Res) => data!.reservations.filter((x) => keyOf(x) === keyOf(r));
  /** El vencimiento que primero se cumple entre varios números sin pagar. */
  const soonestExpiry = (nums: Num[]) => {
    const dated = nums.filter((n) => n.expires_at).sort((a, b) => Date.parse(a.expires_at!) - Date.parse(b.expires_at!));
    return expiry(dated[0] ?? nums[0]);
  };

  function expiry(n: Num): string {
    if (n.status === 'paid') return '';
    if (!n.expires_at) return n.status === 'reserved' ? 'sin vencimiento' : '';
    const hrs = Math.ceil((Date.parse(n.expires_at) - nowMs()) / 3_600_000);
    return hrs < 1 ? 'vence en menos de 1 h' : hrs < 48 ? `vence en ${hrs} h` : `vence en ${Math.round(hrs / 24)} días`;
  }

  /* ---------- Piezas ---------- */
  const badge = (text: string, cls: string) => h('span', { class: `adm-badge ${cls}` }, text);
  const btn = (label: string, onclick: () => void, cls = '') => h('button', { type: 'button', class: cls, onclick }, label);
  const link = (label: string, href: string, cls = '') => h('a', { class: `adm-link ${cls}`, href, target: '_blank', rel: 'noopener noreferrer' }, label);

  /** Ejecuta una acción, refresca los datos y muestra el resultado; los errores se avisan sin romper la pantalla. */
  async function run(fn: () => Promise<unknown>, ok: string, after?: () => void) {
    try { await fn(); await refresh(); say(ok); after?.(); } catch (e) { say((e as Error).message, false); }
  }

  /* ---------- Diálogos ---------- */
  function dialog(build: (close: () => void, render: () => void) => Node[], wide = false, onClose?: () => void) {
    const dlg = h('dialog', { class: `adm-dlg${wide ? ' wide' : ''}` }) as HTMLDialogElement;
    const render = () => dlg.replaceChildren(
      h('button', { class: 'adm-x', type: 'button', 'aria-label': 'Cerrar', onclick: () => dlg.close() }, '×'),
      ...build(() => dlg.close(), render).filter(Boolean), // un hueco (null) no debe pintarse como la palabra "null"
    );
    // onClose se llama enseguida (con lo que ya se cargó al editar) y otra vez al terminar de refrescar: así no hay parpadeo.
    dlg.addEventListener('close', () => { dlg.remove(); onClose?.(); void load().then(paint).catch(() => {}).finally(() => onClose?.()); });
    dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
    document.body.append(dlg);
    render();
    dlg.showModal();
    return { dlg, render };
  }

  /** Formulario para asignar números libres a un cliente. */
  function assignDialog(numbers: number[]) {
    dialog((close) => {
      const name = h('input', { maxLength: 80, placeholder: 'Nombre del cliente', autocomplete: 'off' });
      const contact = h('input', { maxLength: 40, placeholder: '3001234567 o @usuario', autocapitalize: 'none', spellcheck: false, autocomplete: 'off' });
      const paid = h('input', { type: 'checkbox' });
      const err = h('p', { class: 'adm-err', hidden: true });
      const total = numbers.length * price();
      const submit = h('button', { class: 'primary', type: 'button' }, 'Asignar');
      submit.addEventListener('click', async () => {
        err.hidden = true;
        const c = normalize(contact.value);
        const bad = contactError(c);
        if (!name.value.trim()) { err.textContent = 'Escribe el nombre del cliente.'; err.hidden = false; return; }
        if (bad) { err.textContent = bad; err.hidden = false; return; }
        submit.disabled = true;
        try {
          await act('assign', { numbers, name: name.value.trim(), contact: c, paid: paid.checked });
          picked.clear(); selectMode = false;
          close();
          say(`Asignados: ${list(numbers)}.`);
        } catch (e) { err.textContent = (e as Error).message; err.hidden = false; submit.disabled = false; }
      });
      return [
        h('h2', {}, 'Asignar a un cliente'),
        h('p', { class: 'hint' }, `Números ${list(numbers)} · ${peso(total)}. Úsalo para ventas que se cerraron por fuera de la web.`),
        h('label', {}, 'Nombre', name),
        h('label', {}, 'Celular o @usuario de WhatsApp', contact),
        h('label', { class: 'adm-check' }, paid, h('span', {}, 'Ya pagó el total')),
        err,
        h('div', { class: 'actions' }, submit, btn('Cancelar', close)),
      ];
    });
  }

  /** Detalle de un número retenido por un visitante que aún está eligiendo. */
  function heldDialog(n: Num) {
    dialog((close) => [
      h('h2', {}, `Número ${pad(n.number)}`),
      h('p', { class: 'hint' }, `Un visitante lo está eligiendo en la web${n.expires_at ? ` (se libera solo ${expiry({ ...n, status: 'reserved' }).replace('vence ', '')})` : ''}. Si ya no hace falta, puedes liberarlo ahora.`),
      h('div', { class: 'actions' },
        btn('Liberar ahora', () => void run(() => act('release', { numbers: [n.number] }), `El ${pad(n.number)} quedó libre.`, close), 'primary'),
        btn('Cerrar', close)),
    ]);
  }

  /**
   * Todo lo que se puede hacer con un cliente: junta los números de todas sus reservas en este sorteo.
   * Las acciones aplican a los números que estén marcados. Con `onlyThis` (al tocar un número del tablero)
   * solo quedan marcados los de esa reserva.
   */
  function reservationDialog(resId: string, focus?: number, onlyThis = false) {
    const checked = new Set<number>();
    let anchor = resId, started = false, editing = false;
    dialog((close, render) => {
      const first = resOf(anchor);
      const group = first ? sameClient(first) : [];
      const reservations = group.filter((r) => numsOfRes(r.id).length);
      const ids = new Set(reservations.map((r) => r.id));
      const mine = data!.numbers.filter((n) => n.reservation_id && ids.has(n.reservation_id));
      if (!mine.length) {
        return [h('h2', {}, 'Reserva sin números'), h('p', { class: 'hint' }, 'Todos los números de este cliente ya se liberaron.'), h('div', { class: 'actions' }, btn('Cerrar', close))];
      }
      const res = reservations[0]; // la más reciente: de ella salen el nombre y el contacto
      const several = reservations.length > 1;
      if (!started) { mine.filter((n) => !onlyThis || n.reservation_id === resId).forEach((n) => checked.add(n.number)); started = true; }
      for (const n of [...checked]) if (!mine.some((m) => m.number === n)) checked.delete(n);
      const sel = mine.filter((n) => checked.has(n.number));
      const unpaid = sel.filter((n) => n.status !== 'paid');
      const draw = data!.draw!;
      const doRun = (fn: () => Promise<unknown>, ok: string) => run(fn, ok, render);
      const nums = () => [...checked];
      const origin = (r: Res) => `${r.source === 'web' ? 'Reservó en la web' : 'Asignada por el equipo'} · ${when(r.created_at)}`;

      const rows = mine.map((n) => {
        const cb = h('input', { type: 'checkbox', checked: checked.has(n.number) });
        cb.addEventListener('change', () => { cb.checked ? checked.add(n.number) : checked.delete(n.number); render(); });
        const state = n.status === 'paid' ? 'Pagado' : n.paid_amount > 0 ? `Abonó ${peso(n.paid_amount)} de ${peso(price())}` : 'Por pagar';
        const note = [several ? resOf(n.reservation_id)?.code : '', expiry(n)].filter(Boolean).join(' · ');
        return h('label', { class: `adm-num ${n.status}${n.number === focus ? ' focus' : ''}` }, cb, h('b', {}, pad(n.number)), h('span', {}, state), h('small', {}, note));
      });

      // "Corregir datos" cambia las reservas de los números marcados (o todas, si no hay ninguno marcado).
      const marked = reservations.filter((r) => sel.some((n) => n.reservation_id === r.id));
      const targets = marked.length ? marked : reservations;
      const forms = editing ? editForm(targets, (saved) => { editing = false; if (saved) anchor = targets[0].id; render(); }) : null;

      const msgBtns = [];
      if (unpaid.length) {
        msgBtns.push(link('Cobrar por WhatsApp', whatsAppLink(res.contact, res.country_code, cobroMessage({ drawName: draw.name, numbers: unpaid.map((n) => n.number), total: balanceOf(unpaid), abonos: paidOf(unpaid) })), 'wa'));
      }
      if (sel.length && !unpaid.length) {
        msgBtns.push(link('Avisar pago por WhatsApp', whatsAppLink(res.contact, res.country_code, pagoMessage({ drawName: draw.name, numbers: sel.map((n) => n.number) })), 'wa'));
      }

      return [
        h('div', { class: 'adm-head' }, h('h2', {}, res.customer_name), h('span', { class: 'adm-code' }, several ? `${reservations.length} reservas` : res.code)),
        h('p', { class: 'hint' }, `${display(res.contact, res.country_code)}${several ? '' : ` · ${origin(res)}`}`),
        ...(several ? reservations.map((r) => h('p', { class: 'hint', style: 'margin:0' }, `${r.code} · ${r.customer_name} · ${origin(r)}`)) : []),
        h('div', { class: 'adm-nums' }, rows),
        h('div', { class: 'adm-sum' },
          h('span', {}, `${sel.length} de ${mine.length} marcados`),
          h('span', {}, `Total ${peso(sel.length * price())}`),
          h('span', {}, `Pagado ${peso(paidOf(sel))}`),
          h('b', {}, `Saldo ${peso(balanceOf(sel))}`)),
        forms,
        h('div', { class: 'actions wrap' },
          ...msgBtns,
          unpaid.length ? btn('Marcar pagado', () => {
            if (!confirm(`¿Confirmas el pago de ${list(unpaid.map((n) => n.number))} por ${peso(balanceOf(unpaid))}?`)) return;
            void doRun(() => act('mark_paid', { numbers: unpaid.map((n) => n.number) }), 'Pago confirmado.');
          }, 'primary') : null,
          unpaid.length ? btn('Registrar abono', () => abonoPrompt(unpaid, doRun)) : null,
          unpaid.length ? btn('Cambiar vencimiento', () => extendPrompt(unpaid.map((n) => n.number), doRun)) : null,
          sel.length ? btn('Liberar', () => releaseFlow(nums(), sel, doRun, close), 'danger') : null,
          btn('Corregir datos del cliente', () => { editing = !editing; render(); })),
      ];
    }, true);
  }

  function editForm(targets: Res[], done: (saved: boolean) => void) {
    const name = h('input', { value: targets[0].customer_name, maxLength: 80 });
    const contact = h('input', { value: targets[0].contact, maxLength: 40, autocapitalize: 'none', spellcheck: false });
    const err = h('p', { class: 'adm-err', hidden: true });
    const save = h('button', { class: 'primary small', type: 'button' }, 'Guardar datos');
    save.addEventListener('click', async () => {
      const c = normalize(contact.value), bad = contactError(c);
      if (bad) { err.textContent = bad; err.hidden = false; return; }
      save.disabled = true;
      try {
        for (const r of targets) await api('/api/admin/numeros', { action: 'edit_customer', draw: data!.draw!.id, reservation: r.id, name: name.value.trim(), contact: c });
        await refresh(); say('Datos corregidos.'); done(true);
      } catch (e) { err.textContent = (e as Error).message; err.hidden = false; save.disabled = false; }
    });
    return h('div', { class: 'adm-inline' },
      targets.length > 1 ? h('p', { class: 'hint' }, `Se corrige en ${targets.length} reservas: ${targets.map((r) => r.code).join(', ')}.`) : null,
      h('label', {}, 'Nombre', name), h('label', {}, 'Celular o @usuario', contact), err,
      h('div', { class: 'actions' }, save, btn('Cancelar', () => done(false))));
  }

  /** El abono se reparte entre los números marcados, de menor a mayor, hasta agotarlo. */
  function abonoPrompt(unpaid: Num[], doRun: (fn: () => Promise<unknown>, ok: string) => Promise<void>) {
    const owed = balanceOf(unpaid);
    const raw = prompt(`¿Cuánto abonó el cliente? (debe ${peso(owed)})`, '');
    if (raw === null) return;
    const amount = Math.round(Number(raw.replace(/[^\d]/g, '')));
    if (!amount || amount < 1) { say('Escribe un valor mayor a cero.', false); return; }
    if (amount > owed) { say(`El abono (${peso(amount)}) supera lo que debe (${peso(owed)}).`, false); return; }
    void doRun(async () => {
      let left = amount;
      for (const n of [...unpaid].sort((a, b) => a.number - b.number)) {
        if (left <= 0) break;
        const pay = Math.min(left, price() - n.paid_amount);
        if (pay > 0) { await act('add_payment', { number: n.number, amount: pay }); left -= pay; }
      }
    }, `Abono de ${peso(amount)} registrado.`);
  }

  function extendPrompt(numbers: number[], doRun: (fn: () => Promise<unknown>, ok: string) => Promise<void>) {
    const raw = prompt('¿En cuántas horas vence desde ahora? (escribe 0 para que no venza nunca)', String(data!.draw!.reservation_hours));
    if (raw === null) return;
    const hours = Number(raw);
    if (!Number.isInteger(hours) || hours < 0 || hours > 720) { say('Escribe un número de horas entre 0 y 720.', false); return; }
    void doRun(() => act('extend', { numbers, hours }), hours === 0 ? 'Ya no vencen: solo los libera el equipo.' : `Ahora vencen en ${hours} h.`);
  }

  async function releaseFlow(numbers: number[], sel: Num[], doRun: (fn: () => Promise<unknown>, ok: string) => Promise<void>, close: () => void) {
    if (!confirm(`¿Liberar ${list(numbers)}? Quedarán disponibles para otras personas.`)) return;
    try {
      await act('release', { numbers });
    } catch (e) {
      if ((e as Error & { code?: string }).code !== 'has_payments') { say((e as Error).message, false); return; }
      if (!confirm(`Estos números ya tienen ${peso(paidOf(sel))} pagados. Si los liberas, ese dinero deja de estar asociado a ellos (queda en el historial). ¿Seguro que quieres liberarlos?`)) return;
      await doRun(() => act('release', { numbers, force: true }), 'Números liberados.');
      close();
      return;
    }
    await refresh();
    say('Números liberados.');
    close();
  }

  /* ---------- Vista: tablero ---------- */
  function tile(n: Num) {
    const res = resOf(n.reservation_id);
    const partial = n.status === 'reserved' && n.paid_amount > 0;
    const label = n.status === 'held' ? 'eligiendo' : res ? res.customer_name.split(' ')[0].slice(0, 10) : '';
    const cls = `nt ${n.status}${partial ? ' partial' : ''}${picked.has(n.number) ? ' picked' : ''}`;
    const t = h('button', {
      type: 'button', class: cls, style: partial ? `--p:${Math.round((n.paid_amount / price()) * 100)}%` : null,
      'aria-label': `Número ${pad(n.number)}, ${label || 'libre'}`,
      onclick: () => onTile(n),
    }, h('b', {}, pad(n.number)), h('small', {}, label));
    return t;
  }
  function onTile(n: Num) {
    if (selectMode) {
      if (n.status !== 'available') { say('En este modo solo se eligen números libres.', false); return; }
      picked.has(n.number) ? picked.delete(n.number) : picked.add(n.number);
      paint();
      return;
    }
    if (n.status === 'available') assignDialog([n.number]);
    else if (n.status === 'held') heldDialog(n);
    else if (n.reservation_id) reservationDialog(n.reservation_id, n.number, true);
  }

  type Snap = NonNullable<Draw['final_board']>[string];
  const holderOf = (v: Snap | undefined) => ({ status: (v?.status === 'paid' ? 'paid' : v?.status === 'reserved' ? 'reserved' : 'free') as 'paid' | 'reserved' | 'free', name: v?.name ?? null, contact: v?.contact ?? null });

  function snapshotTile(n: number, v: Snap) {
    const d = data!.draw!;
    const status = v.status === 'held' ? 'available' : v.status;
    const partial = status === 'reserved' && v.paid > 0;
    const win = data!.winners.find((w) => w.draw_id === d.id && w.number === n);
    const label = v.name ? v.name.split(' ')[0].slice(0, 10) : '';
    return h('button', {
      type: 'button', class: `nt ${status}${partial ? ' partial' : ''}${win ? ' win' : ''}`, style: partial ? `--p:${Math.round((v.paid / price()) * 100)}%` : null,
      'aria-label': `Número ${pad(n)}, ${label || 'libre'}${win ? ', ganador' : ''}`, onclick: () => snapshotDialog(n),
    }, h('b', {}, pad(n)), h('small', {}, win ? '★ ' + label : label));
  }

  function boardTab() {
    const d = data!.draw!;
    const finished = d.status === 'finished' && d.final_board;
    const legend = h('ul', { class: 'adm-legend', 'aria-hidden': 'true' },
      ...[['available', 'Libre'], ['held', 'Eligiendo (web)'], ['reserved', 'Reservado'], ['partial', 'Con abono'], ['paid', 'Pagado'], ...(finished ? [['win', 'Ganador']] : [])].map(([c, l]) => h('li', {}, h('i', { class: `nt-sw ${c}` }), l)));
    if (finished) {
      const board = d.final_board!;
      return [
        legend,
        h('p', { class: 'hint' }, `Así quedó el tablero al finalizar el sorteo (${when(d.finished_at!)}). Toca un número para ver quién lo tenía.`),
        h('div', { class: 'adm-board', role: 'group', 'aria-label': 'Tablero final del sorteo' }, Array.from({ length: 100 }, (_, n) => snapshotTile(n, board[String(n)] ?? { status: 'available', paid: 0, res: null, code: null, name: null, contact: null, country: null, key: null }))),
      ];
    }
    const bar = selectMode
      ? h('div', { class: 'adm-pick' },
          h('b', {}, picked.size ? `${picked.size} elegidos: ${list([...picked])}` : 'Toca los números libres que quieres asignar'),
          h('div', { class: 'actions' },
            btn(`Asignar${picked.size ? ` (${picked.size})` : ''}`, () => picked.size && assignDialog([...picked]), 'primary small'),
            btn('Cancelar', () => { selectMode = false; picked.clear(); paint(); }, 'small')))
      : h('div', { class: 'adm-pick quiet' }, btn('Asignar varios números a un cliente', () => { selectMode = true; paint(); }, 'small'));
    return [
      legend,
      bar,
      h('div', { class: 'adm-board', role: 'group', 'aria-label': 'Números del sorteo' }, data!.numbers.map(tile)),
    ];
  }

  /* ---------- Vista: reservas ---------- */
  /** Las reservas juntadas por cliente; quien reservó más recientemente va primero. */
  function byClient(reservations: Res[]) {
    const groups = new Map<string, Res[]>();
    for (const r of reservations) {
      const g = groups.get(keyOf(r));
      if (g) g.push(r); else groups.set(keyOf(r), [r]);
    }
    return [...groups.values()];
  }
  const numsOfGroup = (group: Res[]) => group.flatMap((r) => numsOfRes(r.id)).sort((a, b) => a.number - b.number);

  /** Una tarjeta por cliente, con todo lo que tiene en el sorteo. */
  function clientCard(group: Res[]) {
    const live = group.filter((r) => numsOfRes(r.id).length);
    const gone = group.filter((r) => !numsOfRes(r.id).length);
    const mine = numsOfGroup(group);
    const unpaid = mine.filter((n) => n.status !== 'paid');
    const released = !mine.length;
    const shown = released ? group : live;
    const r = shown[0];
    const several = shown.length > 1;
    const state = released ? badge('Liberada', 'off') : unpaid.length ? badge('Por cobrar', 'warn') : badge('Pagada', 'ok');
    const soonest = unpaid.length ? soonestExpiry(unpaid) : '';
    return h('article', { class: `adm-res${released ? ' released' : ''}` },
      h('div', { class: 'adm-res-top' },
        h('span', { class: 'adm-code' }, several ? `${shown.length} reservas` : r.code),
        h('div', { class: 'adm-who' }, h('b', {}, r.customer_name), h('span', {}, display(r.contact, r.country_code))),
        state),
      released
        ? h('p', { class: 'hint' }, 'Sus números se liberaron (vencieron o los liberó el equipo).')
        : h('div', { class: 'adm-chips' }, mine.map((n) => h('span', { class: `adm-chip ${n.status}` }, pad(n.number)))),
      // Con varias reservas, de cuál salió cada número (y el nombre, si esa vez escribió otro).
      ...(several ? shown.map((x) => h('p', { class: 'hint', style: 'margin:0' },
        [x.code, when(x.created_at), list(numsOfRes(x.id).map((n) => n.number)), x.customer_name !== r.customer_name ? x.customer_name : ''].filter(Boolean).join(' · '))) : []),
      !released && gone.length ? h('p', { class: 'hint', style: 'margin:0' }, `Liberadas: ${gone.map((x) => x.code).join(', ')}`) : null,
      released ? null : h('p', { class: 'adm-money' },
        h('span', {}, `Total ${peso(mine.length * price())}`), h('span', {}, `Pagado ${peso(paidOf(mine))}`),
        unpaid.length ? h('b', {}, `Debe ${peso(balanceOf(mine))}`) : null, soonest ? h('small', {}, soonest) : null),
      h('div', { class: 'actions' },
        unpaid.length ? link('Cobrar por WhatsApp', whatsAppLink(r.contact, r.country_code, cobroMessage({ drawName: data!.draw!.name, numbers: unpaid.map((n) => n.number), total: balanceOf(unpaid), abonos: paidOf(unpaid) })), 'wa small') : null,
        unpaid.length ? btn('Marcar pagado', () => {
          if (!confirm(`¿Confirmas el pago de ${r.customer_name} (${list(unpaid.map((n) => n.number))}) por ${peso(balanceOf(unpaid))}?`)) return;
          void run(() => act('mark_paid', { numbers: unpaid.map((n) => n.number) }), 'Pago confirmado.');
        }, 'primary small') : null,
        btn(released ? 'Ver' : 'Abrir', () => reservationDialog(r.id), 'small')));
  }

  function reservationsTab() {
    const box = h('div', { class: 'adm-list' });
    const fill = () => {
      const q = search.trim().toLowerCase();
      const pool = filter === 'liberadas' ? data!.reservations.filter((r) => !numsOfRes(r.id).length) : data!.reservations;
      const rows = byClient(pool).filter((group) => {
        const mine = numsOfGroup(group);
        const unpaid = mine.some((n) => n.status !== 'paid');
        if (filter === 'pendientes' && !(mine.length && unpaid)) return false;
        if (filter === 'pagadas' && !(mine.length && !unpaid)) return false;
        if (!q) return true;
        return mine.some((n) => pad(n.number) === q)
          || group.some((r) => r.code.toLowerCase().includes(q) || r.customer_name.toLowerCase().includes(q) || matchesSearch(r.contact, search));
      });
      box.replaceChildren(...(rows.length ? rows.map(clientCard) : [h('p', { class: 'hint' }, 'No hay reservas con ese filtro.')]));
    };
    const s = h('input', { type: 'search', placeholder: 'Buscar por nombre, celular, @usuario, código o número', value: search });
    s.addEventListener('input', () => { search = s.value; fill(); });
    const f = h('select', { 'aria-label': 'Filtrar reservas' },
      ...(['pendientes', 'pagadas', 'liberadas', 'todas'] as const).map((v) => h('option', { value: v, selected: v === filter }, { pendientes: 'Por cobrar', pagadas: 'Pagadas', liberadas: 'Liberadas', todas: 'Todas' }[v])));
    f.addEventListener('change', () => { filter = f.value as typeof filter; fill(); });
    fill();
    return [h('div', { class: 'adm-filters' }, s, f), box];
  }

  /* ---------- Buscador de clientes con sugerencias ---------- */
  type Range = [number, number];
  /** Sin tildes ni mayúsculas, letra por letra: así las posiciones coinciden con el texto original. */
  const fold = (s: string) => s.split('').map((c) => (c.normalize('NFD')[0] ?? c).toLowerCase()[0] ?? c).join('');
  const textRange = (text: string, q: string): Range | null => {
    const i = fold(text).indexOf(q);
    return i < 0 || !q ? null : [i, i + q.length];
  };
  /** Busca los dígitos en un celular sin importar el formato; devuelve dónde quedan en el texto. */
  const digitRange = (text: string, digits: string): Range | null => {
    const at: number[] = [];
    let all = '';
    text.split('').forEach((c, i) => { if (/\d/.test(c)) { at.push(i); all += c; } });
    const i = all.indexOf(digits);
    return i < 0 || !digits ? null : [at[i], at[i + digits.length - 1] + 1];
  };
  const mark = (text: string, r: Range | null): (string | Node)[] =>
    r ? [text.slice(0, r[0]), h('mark', {}, text.slice(r[0], r[1])), text.slice(r[1])] : [text];

  interface Hit { r: Res; mine: Num[]; rank: number; focus?: number; shown: string; nameAt: Range | null; alias: Res | null; contactAt: Range | null; code: Res | null; codeAt: Range | null }
  /** Clientes del sorteo que coinciden con lo escrito: por nombre, celular, @usuario, código o número de la rifa. */
  function suggest(raw: string): Hit[] {
    const q = raw.trim();
    if (!q) return [];
    const word = fold(q).replace(/^@/, '') || fold(q);
    const digits = q.replace(/[\s+\-().]/g, '');
    const numeric = /^\d+$/.test(digits);
    const hits: Hit[] = [];
    for (const group of byClient(data!.reservations)) {
      const live = group.filter((r) => numsOfRes(r.id).length);
      if (!live.length) continue;
      const mine = numsOfGroup(live);
      const r = live[0]; // la más reciente: de ella salen el nombre y el contacto que se muestran
      const shown = display(r.contact, r.country_code);
      const v = r.contact.trim(), off = Math.max(0, shown.indexOf(v));
      const inContact = isUsername(v) ? textRange(v, word) : numeric ? digitRange(v, digits) : null;
      const contactAt: Range | null = inContact ? [inContact[0] + off, inContact[1] + off] : null;
      const nameOwner = numeric ? null : live.find((x) => textRange(x.customer_name, word)) ?? null;
      const nameAt = nameOwner === r ? textRange(r.customer_name, word) : null;
      const code = q.length >= 3 ? live.find((x) => textRange(x.code, word)) ?? null : null; // con 1 o 2 letras casi todo coincidiría
      const focus = numeric && digits.length <= 2 && mine.some((n) => n.number === Number(digits)) ? Number(digits) : undefined;
      if (!nameOwner && !contactAt && !code && focus === undefined) continue;
      const rank = focus !== undefined ? 0 : (nameAt?.[0] === 0 || inContact?.[0] === 0) ? 1 : nameOwner || contactAt ? 2 : 3;
      hits.push({ r, mine, rank, focus, shown, nameAt, alias: nameOwner && nameOwner !== r ? nameOwner : null, contactAt, code, codeAt: code ? textRange(code.code, word) : null });
    }
    return hits.sort((a, b) => a.rank - b.rank); // a igual rango, el más reciente primero
  }

  function searchBar() {
    const input = h('input', { type: 'search', placeholder: 'Buscar cliente: nombre, celular, @usuario, código o número', value: query, autocomplete: 'off', spellcheck: false, 'aria-label': 'Buscar cliente en este sorteo', role: 'combobox', 'aria-expanded': 'false', 'aria-controls': 'adm-sug' }) as HTMLInputElement;
    const list = h('div', { class: 'adm-sug', id: 'adm-sug', role: 'listbox', hidden: true });
    let hits: Hit[] = [], active = -1;

    const close = () => { list.hidden = true; input.setAttribute('aria-expanded', 'false'); active = -1; };
    const choose = (hit: Hit) => { close(); reservationDialog(hit.r.id, hit.focus); };
    const paintActive = () => list.querySelectorAll('.adm-sug-item').forEach((el, i) => el.classList.toggle('on', i === active));

    function open() {
      query = input.value;
      hits = suggest(query);
      active = hits.length ? 0 : -1;
      if (!query.trim()) { close(); return; }
      const shownHits = hits.slice(0, 8);
      list.replaceChildren(...(shownHits.length ? shownHits.map((x, i) => {
        const unpaid = x.mine.filter((n) => n.status !== 'paid');
        const chips = x.mine.slice(0, 10).map((n) => h('span', { class: `adm-chip ${n.status}${n.number === x.focus ? ' hit' : ''}` }, pad(n.number)));
        if (x.mine.length > 10) chips.push(h('span', { class: 'hint' }, `+${x.mine.length - 10}`));
        const item = h('button', { type: 'button', class: 'adm-sug-item', role: 'option', 'data-i': i },
          h('span', { class: 'adm-sug-who' },
            h('b', {}, ...mark(x.r.customer_name, x.nameAt)),
            h('small', {}, ...mark(x.shown, x.contactAt)),
            x.alias ? h('small', {}, '· también como ', ...mark(x.alias.customer_name, textRange(x.alias.customer_name, fold(query.trim()).replace(/^@/, '')))) : null,
            x.code ? h('span', { class: 'adm-code tiny' }, ...mark(x.code.code, x.codeAt)) : null),
          h('span', { class: 'adm-chips' }, chips, unpaid.length ? badge(`Debe ${peso(balanceOf(x.mine))}`, 'warn') : badge('Pagado', 'ok')));
        item.addEventListener('click', () => choose(x));
        return item;
      }) : [h('p', { class: 'hint', style: 'margin:10px 12px' }, 'Nadie coincide con lo que escribiste en este sorteo.')]),
      ...(hits.length > 8 ? [h('p', { class: 'hint', style: 'margin:6px 12px 10px' }, `Y ${hits.length - 8} más: escribe un poco más para afinar.`)] : []));
      list.hidden = false;
      input.setAttribute('aria-expanded', 'true');
      paintActive();
    }

    input.addEventListener('input', open);
    input.addEventListener('focus', open);
    input.addEventListener('blur', () => window.setTimeout(close, 150)); // deja pasar el toque en una sugerencia
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { close(); return; }
      if (!hits.length || list.hidden) return;
      const n = Math.min(hits.length, 8);
      if (e.key === 'ArrowDown') { active = (active + 1) % n; paintActive(); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { active = (active - 1 + n) % n; paintActive(); e.preventDefault(); }
      else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); choose(hits[active]); }
    });
    // Tocar una sugerencia no debe quitarle el foco al campo antes de tiempo.
    list.addEventListener('pointerdown', (e) => e.preventDefault());
    return h('div', { class: 'adm-search' }, input, list);
  }

  /* ---------- Compartir la tabla como imagen ---------- */
  const SHARE_KEY = (id: string) => `adm_share_msg_${id}`;
  function shareDialog() {
    const d = data!.draw!;
    const finished = d.status === 'finished' && d.final_board;
    const taken = new Set<number>(finished
      ? Object.entries(d.final_board!).filter(([, v]) => v.status === 'reserved' || v.status === 'paid').map(([n]) => Number(n))
      : data!.numbers.filter((n) => n.status === 'reserved' || n.status === 'paid').map((n) => n.number));
    const prize = (v: string | null) => (v ? money(v) : '');
    // El mismo texto de la app Android; se puede cambiar y se recuerda en este navegador.
    const defaultMessage = [
      '🔥 ¡YA ESTÁ AQUÍ! 🔥', '💥 COLRIFAS PRESENTE CON TODO 💥', '', `SORTEO HOY CON LA ${d.name}`, '', '😱 MIRA ESTOS PREMIOS:',
      ...(d.prize_first2 ? [`⭐${prize(d.prize_first2)} 2 Primeras cifras`] : []),
      ...(d.prize_middle2 ? [`⭐${prize(d.prize_middle2)} 2 cifras del Medio`] : []),
      ...(d.prize_last2 ? [`⭐${prize(d.prize_last2)} 2 últimas cifras`] : []),
      '', `💸 Valor: solo a ${peso(d.price_per_number)} el número`, '',
      '⚠️ TIEMPO LÍMITE', '✅ Hoy hasta 7:00 PM → PAGOS CONFIRMADOS', '🚫 Después de 7:00 PM → Se liberan sin pago', '',
      '¿QUE ESPERAS? ¡TUS NÚMEROS SE VAN! PARTICIPA YA👆',
    ].join('\n');
    let saved: string | null = null;
    try { saved = localStorage.getItem(SHARE_KEY(d.id)); } catch { /* sin almacenamiento */ }

    const message = h('textarea', { rows: 9, value: saved ?? defaultMessage, 'aria-label': 'Mensaje que acompaña la imagen' }) as HTMLTextAreaElement;
    message.addEventListener('input', () => { try { localStorage.setItem(SHARE_KEY(d.id), message.value); } catch { /* sin almacenamiento */ } });
    const preview = h('img', { alt: 'Vista previa de la tabla', class: 'adm-share-img' }) as HTMLImageElement;
    const note = h('p', { class: 'hint' }, 'Preparando la imagen…');
    let blob: Blob | null = null, url = '';
    const file = () => new File([blob!], `tabla-${d.name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'sorteo'}.png`, { type: 'image/png' });

    const share = h('button', { type: 'button', class: 'primary', disabled: true }, 'Compartir por WhatsApp') as HTMLButtonElement;
    const download = h('button', { type: 'button', disabled: true }, 'Descargar imagen') as HTMLButtonElement;
    const copyImg = h('button', { type: 'button', disabled: true }, 'Copiar imagen') as HTMLButtonElement;
    const copyMsg = btn('Copiar mensaje', async () => {
      try { await navigator.clipboard.writeText(message.value); say('Mensaje copiado.'); } catch { message.select(); say('Selecciona el texto y cópialo.', false); }
    });

    share.addEventListener('click', async () => {
      try { await navigator.share({ files: [file()], text: message.value }); } catch (e) { if ((e as Error).name !== 'AbortError') say('No se pudo abrir el menú de compartir. Usa "Descargar imagen".', false); }
    });
    download.addEventListener('click', () => {
      const a = h('a', { href: url, download: file().name }) as HTMLAnchorElement;
      document.body.append(a); a.click(); a.remove();
    });
    copyImg.addEventListener('click', async () => {
      try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob! })]); say('Imagen copiada. Pégala en WhatsApp con Ctrl+V (o mantén presionado y Pegar).'); }
      catch { say('Este navegador no deja copiar la imagen. Usa "Descargar imagen".', false); }
    });

    void renderBoardImage({
      company: 'COLRIFAS', name: d.name, dateLabel: d.draw_time ? `${fmtDate(d.draw_date)} · ${hourLabel(d.draw_time)}` : fmtDate(d.draw_date), price: d.price_per_number, taken,
      prizes: [d.prize_first2 && `2 Primeras: ${prize(d.prize_first2)}`, d.prize_middle2 && `2 Medio: ${prize(d.prize_middle2)}`, d.prize_last2 && `2 Últimas: ${prize(d.prize_last2)}`].filter(Boolean) as string[],
      logoUrl: '/img/logo-colrifas-grande.png',
    }).then((b) => {
      blob = b; url = URL.createObjectURL(b); preview.src = url;
      const canShare = typeof navigator.canShare === 'function' && navigator.canShare({ files: [file()] });
      note.textContent = canShare
        ? 'Toca "Compartir por WhatsApp", elige el chat o el grupo y listo.'
        : 'Descarga o copia la imagen y pégala en WhatsApp junto con el mensaje (en el celular aparece el botón Compartir).';
      share.hidden = !canShare; share.disabled = !canShare;
      download.disabled = false;
      copyImg.disabled = typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write;
    }).catch((e: Error) => { note.textContent = e.message; note.className = 'adm-err'; });

    dialog((close) => [
      h('h2', {}, 'Compartir la tabla'),
      h('p', { class: 'hint' }, `${d.name} · ${taken.size} ocupados, ${100 - taken.size} disponibles. Es la misma imagen de la app: no muestra nombres de nadie.`),
      preview, note,
      h('label', {}, 'Mensaje que la acompaña (se recuerda para este sorteo)', message),
      h('div', { class: 'actions wrap' }, share, download, copyImg, copyMsg, btn('Cerrar', close)),
    ], true, () => { if (url) URL.revokeObjectURL(url); });
  }

  /* ---------- Vista: historial ---------- */
  function historyTab() {
    if (!data!.audit.length) return [h('p', { class: 'hint' }, 'Todavía no hay movimientos.')];
    return [h('div', { class: 'adm-list' }, data!.audit.map((a) => {
      const code = resOf(a.reservation_id)?.code;
      const extra = a.action === 'abono' ? ` · ${peso(a.detail?.amount ?? 0)}` : a.action === 'liberar' && a.detail?.paid_amount_lost ? ` · se perdió el registro de ${peso(a.detail.paid_amount_lost)} pagados` : '';
      return h('div', { class: 'adm-log' },
        h('small', {}, when(a.at)),
        h('div', {}, h('b', {}, ACTION_LABEL[a.action] ?? a.action), a.numbers?.length ? ` · ${list(a.numbers)}` : '', code ? h('span', { class: 'adm-code tiny' }, code) : null, extra),
        h('small', {}, a.actor === 'web' ? 'cliente' : a.actor));
    }))];
  }

  /* ---------- Finalizar el sorteo y ganadores ---------- */
  const holderLive = (n: number) => {
    const row = byNum(n), res = resOf(row.reservation_id);
    return { status: (row.status === 'paid' ? 'paid' : row.status === 'reserved' ? 'reserved' : 'free') as 'paid' | 'reserved' | 'free', name: res?.customer_name ?? null, contact: res?.contact ?? null };
  };
  const holderBadge = (st: 'paid' | 'reserved' | 'free') =>
    st === 'paid' ? badge('Pagado', 'ok') : st === 'reserved' ? badge('Reservado sin pagar', 'warn') : badge('Nadie lo tenía', 'off');

  /** Pide el resultado de la lotería, muestra quién ganaría y, al confirmar, finaliza el sorteo. */
  function finishDialog(correcting: boolean) {
    const d = data!.draw!;
    dialog((close) => {
      const input = h('input', { inputMode: 'numeric', maxLength: 4, placeholder: 'Ej: 4719', value: correcting ? d.winning_number ?? '' : '', autocomplete: 'off', class: 'adm-lottery' });
      const unpaidN = data!.numbers.filter((n) => n.status === 'held' || (n.status === 'reserved' && n.paid_amount === 0)).length;
      const release = h('input', { type: 'checkbox', checked: true });
      const preview = h('div', { class: 'adm-prev' });
      const go2 = h('button', { class: 'primary', type: 'button', disabled: true }, correcting ? 'Corregir resultado' : 'Finalizar sorteo');
      const digits = () => input.value.replace(/\D/g, '').slice(0, 4);
      const fill = () => {
        const v = digits();
        go2.disabled = v.length !== 4;
        if (v.length !== 4) { preview.replaceChildren(h('p', { class: 'hint' }, 'Escribe las 4 cifras del resultado de la lotería para ver quién ganaría.')); return; }
        preview.replaceChildren(...PRIZE_ORDER.filter((k) => d[`prize_${k}` as 'prize_last2']).map((k) => {
          const n = pairFor(v, k);
          const who = correcting && d.final_board ? holderOf(d.final_board[String(n)]) : holderLive(n);
          return h('div', { class: 'adm-prev-row' },
            h('div', {}, h('small', {}, PRIZE_NAME[k]), h('b', {}, `${pad(n)} · ${money(d[`prize_${k}` as 'prize_last2']!)}`)),
            h('div', {}, who.name ? h('b', {}, who.name) : h('span', { class: 'hint' }, 'Sin dueño'), holderBadge(who.status)));
        }));
      };
      input.addEventListener('input', () => { input.value = digits(); fill(); });
      go2.addEventListener('click', () => {
        const v = digits();
        if (!confirm(correcting ? `¿Corregir el resultado a ${v}? Se recalculan los ganadores.` : `¿Finalizar el sorteo con el resultado ${v}? Se cierra la venta y se registran los ganadores.`)) return;
        go2.disabled = true;
        void run(() => act('finish', { number: v, releaseUnpaid: !correcting && release.checked }), 'Sorteo finalizado.', () => { close(); winnersDialog(); })
          .finally(() => { if (go2.isConnected) go2.disabled = digits().length !== 4; });
      });
      fill();
      return [
        h('h2', {}, correcting ? 'Corregir resultado' : 'Finalizar sorteo'),
        h('p', { class: 'hint' }, correcting
          ? 'Escribe el resultado correcto. Los ganadores se recalculan con el tablero tal como quedó al finalizar.'
          : 'Escribe el resultado de la lotería. Se cierra la venta, se registran los ganadores y el tablero queda guardado tal como está ahora.'),
        h('label', {}, 'Resultado de la lotería (4 cifras)', input),
        preview,
        correcting ? null : h('label', { class: 'adm-check' }, release, h('span', {}, unpaidN ? `Liberar los ${unpaidN} números reservados sin pagar (no participan)` : 'No hay números reservados sin pagar')),
        h('div', { class: 'actions' }, go2, btn('Cancelar', close)),
      ];
    }, true);
  }

  /** Los ganadores de un sorteo finalizado, con el botón para escribirles. */
  function winnersDialog() {
    dialog((close) => {
      const d = data!.draw!;
      const ws = data!.winners.filter((w) => w.draw_id === d.id).sort((a, b) => PRIZE_ORDER.indexOf(a.prize_key) - PRIZE_ORDER.indexOf(b.prize_key));
      return [
        h('h2', {}, 'Ganadores'),
        h('p', { class: 'hint' }, `${d.name} · lotería ${d.winning_number ?? ''}`),
        ws.length ? h('div', { class: 'adm-prev' }, ws.map((w) => {
          const wa = w.contact && w.holder_status !== 'free'
            ? link('Avisar por WhatsApp', whatsAppLink(w.contact, w.country_code ?? '57', ganadorMessage({ drawName: d.name, number: w.number, prize: money(w.prize), label: PRIZE_NAME[w.prize_key] })), 'wa small')
            : null;
          return h('div', { class: 'adm-prev-row' },
            h('div', {}, h('small', {}, PRIZE_NAME[w.prize_key]), h('b', {}, `${pad(w.number)} · ${money(w.prize)}`)),
            h('div', {}, w.customer_name ? h('b', {}, w.customer_name) : h('span', { class: 'hint' }, 'Sin dueño'),
              w.contact ? h('small', {}, display(w.contact, w.country_code ?? '57')) : null, holderBadge(w.holder_status), wa));
        })) : h('p', { class: 'hint' }, 'Este sorteo no tiene premios configurados, así que no hay ganadores que mostrar.'),
        ws.some((w) => w.holder_status === 'reserved') ? h('p', { class: 'adm-err' }, 'Un ganador tenía el número reservado pero sin pagar. Decidan con su regla si el premio se entrega o queda desierto.') : null,
        h('div', { class: 'actions wrap' },
          btn('Publicar en la web', () => { close(); publishToWeb(); }, 'primary'),
          btn('Corregir resultado', () => { close(); finishDialog(true); }),
          btn('Cerrar', close)),
      ];
    }, true);
  }

  /** Lleva el resultado al formulario de "Sorteos realizados" ya lleno, para agregar las fotos de evidencia y publicar. */
  function publishToWeb() {
    const d = data!.draw!;
    const ws = data!.winners.filter((w) => w.draw_id === d.id);
    const results: Record<string, { prize: string; winner: string }> = {};
    for (const k of PRIZE_ORDER) {
      const w = ws.find((x) => x.prize_key === k);
      if (w) results[k] = { prize: w.prize, winner: w.holder_status === 'paid' ? publicWinner(w.contact) : 'Desierto' };
    }
    try { sessionStorage.setItem('adm_prefill', JSON.stringify({ date: d.draw_date, number: d.winning_number ?? '', note: '', results })); } catch { /* sin almacenamiento */ }
    go('#realizados/nuevo');
  }

  /** Quién tenía un número cuando se finalizó el sorteo. */
  function snapshotDialog(n: number) {
    dialog((close) => {
      const d = data!.draw!;
      const v = d.final_board?.[String(n)];
      const w = data!.winners.find((x) => x.draw_id === d.id && x.number === n);
      const st = holderOf(v);
      return [
        h('h2', {}, `Número ${pad(n)}`),
        w ? h('p', { class: 'adm-win-note' }, `★ Ganó ${money(w.prize)} (${PRIZE_NAME[w.prize_key]})`) : null,
        v?.name ? h('div', { class: 'adm-sum' }, h('b', {}, v.name), h('span', {}, display(v.contact, v.country ?? '57')), v.code ? h('span', { class: 'adm-code' }, v.code) : null) : h('p', { class: 'hint' }, 'Nadie lo tenía.'),
        v?.name ? h('p', { class: 'hint' }, `${st.status === 'paid' ? 'Pagado' : 'Reservado sin completar el pago'}${v.paid ? ` · pagó ${peso(v.paid)}` : ''}`) : null,
        h('div', { class: 'actions' }, v?.contact ? link('Escribir por WhatsApp', whatsAppLink(v.contact, v.country ?? '57', 'Hola 👋'), 'wa') : null, btn('Cerrar', close)),
      ];
    });
  }

  /* ---------- Vista de entrada: lista de sorteos ---------- */
  function drawCard(d: Draw) {
    const sm = data!.summary.find((x) => x.draw_id === d.id);
    const ws = data!.winners.filter((w) => w.draw_id === d.id).sort((a, b) => PRIZE_ORDER.indexOf(a.prize_key) - PRIZE_ORDER.indexOf(b.prize_key));
    const open = () => { drawId = d.id; picked.clear(); selectMode = false; go('#numeros/tablero'); };
    const team = data!.teamNumbers?.find((t) => t.id === d.team_number_id);
    return h('article', { class: 'adm-res' },
      h('div', { class: 'adm-res-top' },
        h('div', { class: 'adm-who' }, h('b', {}, d.name), h('span', {}, `${drawWhen(d)} · ${peso(d.price_per_number)} por número${team ? ` · ${team.label}` : ''}`)),
        badge(d.status === 'finished' ? `Finalizado · ${d.winning_number}` : STATUS_LABEL[d.status], d.status === 'open' ? 'ok' : d.status === 'finished' ? 'done' : d.status === 'closed' ? 'off' : 'warn')),
      sm ? h('p', { class: 'adm-money' }, h('span', {}, `Recaudado ${peso(Number(sm.collected))}`), h('span', {}, `${sm.numbers_paid} pagados`), d.status === 'finished' ? null : h('span', {}, `${sm.numbers_reserved} reservados`), h('span', {}, `${sm.customers} clientes`)) : null,
      d.status === 'open' && d.closes_at ? h('p', { class: 'hint', style: 'margin:0' }, `La venta cierra sola ${when(d.closes_at)}`) : null,
      ws.length ? h('div', { class: 'adm-chips' }, ws.map((w) => h('span', { class: `adm-chip ${w.holder_status === 'paid' ? 'paid' : ''}` }, `${pad(w.number)} · ${w.customer_name ?? 'sin dueño'}`))) : null,
      h('div', { class: 'actions' }, btn('Abrir sorteo', open, 'primary small')));
  }

  /** Con la venta abierta primero, luego las cerradas, los borradores y al final los finalizados (los más recientes arriba). */
  function drawsList() {
    const by = (st: Draw['status'], desc = false) => data!.draws.filter((d) => d.status === st).sort((a, b) => (desc ? -1 : 1) * a.draw_date.localeCompare(b.draw_date));
    const groups: [string, string, Draw[]][] = [
      ['Con la venta abierta', 'Los clientes pueden elegir números en la web.', by('open')],
      ['Con la venta cerrada', 'Siguen en curso: se cobra y se gestiona, pero ya no se venden números.', by('closed')],
      ['Borradores', 'Todavía no se ven en la web.', by('draft')],
      ['Finalizados', 'Ya se jugaron. Quedan guardados como historial.', by('finished', true)],
    ];
    return groups.filter(([, , list]) => list.length).flatMap(([title, hint, list]) => [
      h('h2', { style: 'margin:18px 0 2px' }, `${title} · ${list.length}`),
      h('p', { class: 'hint' }, hint),
      h('div', { class: 'adm-list' }, list.map(drawCard)),
    ]);
  }

  /* ---------- Marco: sorteo, cifras y pestañas ---------- */
  function emptyState() {
    return h('div', { class: 'card' }, h('h2', {}, 'Todavía no hay un sorteo'),
      h('p', { class: 'hint' }, 'Crea el sorteo con su valor por número y ábrelo para que los clientes puedan elegir sus números en la web.'),
      h('div', { class: 'actions' }, btn('Crear el primer sorteo', () => go('#numeros/sorteo/nuevo'), 'primary'), data?.teamNumbers ? btn('WhatsApp del equipo', () => go('#numeros/whatsapp')) : null));
  }

  /** Elimina un sorteo de prueba. Pide escribir su nombre; el servidor rechaza los que tienen pagos o ya se finalizaron. */
  function deleteDraw() {
    const d = data!.draw!;
    const n = data!.reservations.length;
    const typed = prompt(
      `Vas a ELIMINAR "${d.name}".\n\nSe borrarán sus 100 números, ${n} ${n === 1 ? 'reserva' : 'reservas'} y su historial. Esto no se puede deshacer. ` +
      `Solo es posible si nunca tuvo pagos.\n\nPara confirmar, escribe el nombre exacto del sorteo:`, '');
    if (typed === null) return;
    if (typed.trim() !== d.name) { say('El nombre no coincide. No se eliminó nada.', false); return; }
    void run(() => act('delete_draw'), `Sorteo "${d.name}" eliminado.`, () => go('#numeros'));
  }

  const setStatus = (label: string, status: 'open' | 'closed', ok: string, ask?: string, primary = false) =>
    btn(label, () => { if (ask && !confirm(ask)) return; void run(() => act('set_status', { status }), ok); }, primary ? 'primary' : '');

  const phoneText = (p: string) => (p.startsWith('57') && p.length === 12 ? `${p.slice(2, 5)} ${p.slice(5, 8)} ${p.slice(8)}` : `+${p}`);
  const teamText = (id?: string | null) => {
    const t = data!.teamNumbers?.find((x) => x.id === id);
    return t ? `Las reservas llegan a: ${t.label} · ${phoneText(t.phone)}` : 'Este sorteo no tiene WhatsApp elegido: edítalo y escoge uno.';
  };

  /* ---------- Números de WhatsApp del equipo ---------- */
  /** Lista editable de los WhatsApp del equipo. Se usa en su propia página y dentro de una ventana al crear un sorteo. */
  function teamNumbersPanel(withTitle: boolean) {
    const wrap = h('div');
    const render = () => {
      const row = (t?: TeamNumber) => {
        const label = h('input', { value: t?.label ?? '', maxLength: 40, placeholder: 'Ej: Ventas Camila' });
        const phone = h('input', { value: t ? phoneText(t.phone) : '', maxLength: 20, inputMode: 'tel', placeholder: '300 123 4567' });
        const send = async (body: Record<string, unknown>, ok: string) => {
          try { await api('/api/admin/numeros', body); await load(); render(); say(ok); } catch (e) { say((e as Error).message, false); }
        };
        return h('div', { class: 'card' },
          t ? null : h('h3', { style: 'margin-top:0' }, 'Agregar un número'),
          h('div', { class: 'row' }, h('label', {}, 'Nombre', label), h('label', {}, 'Celular de WhatsApp', phone)),
          h('div', { class: 'actions' },
            btn(t ? 'Guardar' : 'Agregar', () => void send({ action: 'save_number', id: t?.id, label: label.value, phone: phone.value }, 'Número guardado.'), 'primary small'),
            t ? btn('Eliminar', () => { if (confirm(`¿Eliminar el número ${t.label}?`)) void send({ action: 'delete_number', id: t.id }, 'Número eliminado.'); }, 'danger small') : null));
      };
      const list = data?.teamNumbers;
      wrap.replaceChildren(...(list
        ? [...(withTitle ? [h('h2', {}, 'WhatsApp del equipo'), h('p', { class: 'hint' }, 'A estos números pueden llegar las reservas hechas en la web. En cada sorteo se elige uno.')] : []), ...list.map((t) => row(t)), row()]
        : [h('p', { class: 'adm-err' }, 'Falta ejecutar la migración 0004 en Supabase (SQL Editor).')]));
    };
    render();
    return wrap;
  }

  function numbersView() {
    return [kit.back('#numeros', '← Volver a números y reservas'), teamNumbersPanel(true)];
  }

  /** Ventana para administrar los números sin salir del formulario del sorteo (no se pierde lo ya escrito). */
  function numbersDialog(onClose: () => void) {
    dialog((close) => [
      h('h2', {}, 'WhatsApp del equipo'),
      h('p', { class: 'hint' }, 'Agrega, cambia o elimina números. Al cerrar, vuelves al sorteo con todo lo que ya escribiste.'),
      teamNumbersPanel(false),
      h('div', { class: 'actions' }, btn('Listo', close, 'primary')),
    ], true, onClose);
  }

  function headerCard() {
    const d = data!.draw!;
    const sel = h('select', { 'aria-label': 'Sorteo' }, data!.draws.map((x) => h('option', { value: x.id, selected: x.id === d.id }, `${x.name} · ${drawWhen(x)}`)));
    sel.addEventListener('change', () => { drawId = sel.value; picked.clear(); selectMode = false; void load().then(paint).catch((e) => say(e.message, false)); });
    const finished = d.status === 'finished';
    const prizes = [d.prize_last2, d.prize_first2, d.prize_middle2].filter(Boolean).length;
    const info = finished
      ? `Resultado de la lotería: ${d.winning_number} · finalizado ${d.finished_at ? when(d.finished_at) : ''} · ${peso(d.price_per_number)} por número`
      : `${peso(d.price_per_number)} por número · ${prizes} premio(s) · retención ${d.hold_minutes} min · ${d.auto_release === false ? 'las reservas no vencen (las libera el equipo)' : `reservas vencen en ${d.reservation_hours} h`} · máx. ${d.max_numbers_per_reservation} por reserva${d.status === 'open' && d.closes_at ? ` · la venta cierra sola ${when(d.closes_at)}` : ''}`;
    const canFinish = data!.migrated;
    const acts: (Node | null)[] = [];
    if (d.status === 'draft') acts.push(setStatus('Abrir venta', 'open', 'Venta abierta: ya se ve en la web.', undefined, true));
    if (d.status === 'open') {
      if (canFinish) acts.push(btn('Finalizar sorteo', () => finishDialog(false), 'primary'));
      acts.push(setStatus('Cerrar venta', 'closed', 'Venta cerrada.', '¿Cerrar la venta? Los clientes ya no podrán elegir números. Lo reservado se conserva.'));
    }
    if (d.status === 'closed') {
      if (canFinish) acts.push(btn('Finalizar sorteo', () => finishDialog(false), 'primary'));
      acts.push(setStatus('Reabrir venta', 'open', 'Venta abierta de nuevo.'));
    }
    if (finished) acts.push(btn('Ver ganadores', () => winnersDialog(), 'primary'), btn('Publicar en la web', publishToWeb), btn('Corregir resultado', () => finishDialog(true)));
    else acts.push(btn('Editar sorteo', () => go('#numeros/sorteo/editar')));
    acts.push(btn('Nuevo sorteo', () => go('#numeros/sorteo/nuevo')));
    if (!finished) acts.push(btn('Eliminar sorteo', () => deleteDraw(), 'danger'));
    if (data!.teamNumbers) acts.push(btn('WhatsApp del equipo', () => go('#numeros/whatsapp')));
    if (d.status === 'open') acts.push(link('Ver en la web ↗', '/#numeros'));
    if (d.status !== 'draft') acts.push(btn('Compartir tabla', shareDialog));
    acts.push(btn('Actualizar', () => void refresh().then(() => say('Actualizado.')).catch((e) => say(e.message, false))));
    return h('div', { class: 'card adm-draw' },
      h('div', { class: 'adm-draw-top' }, sel, badge(finished ? `Finalizado · ${d.winning_number}` : STATUS_LABEL[d.status], d.status === 'open' ? 'ok' : finished ? 'done' : d.status === 'closed' ? 'off' : 'warn')),
      h('p', { class: 'hint' }, info),
      !finished && data!.teamNumbers ? h('p', { class: 'hint' }, teamText(d.team_number_id)) : null,
      h('div', { class: 'actions wrap' }, ...acts));
  }

  function statsRow() {
    const d = data!.draw!;
    const snap = d.status === 'finished' && d.final_board ? Object.values(d.final_board) : null;
    const rows = snap ? snap.map((v) => ({ status: v.status === 'held' ? 'available' : v.status, paid: v.paid })) : data!.numbers.map((n) => ({ status: n.status as string, paid: n.paid_amount }));
    const c: Record<string, number> = { available: 0, held: 0, reserved: 0, paid: 0 };
    for (const r of rows) c[r.status]++;
    const sumRow = data!.summary.find((x) => x.draw_id === d.id);
    const collected = sumRow ? Number(sumRow.collected) : rows.reduce((a, r) => a + r.paid, 0);
    const owed = rows.filter((r) => r.status === 'reserved').reduce((a, r) => a + Math.max(0, price() - r.paid), 0);
    const stat = (v: string, l: string, cls = '') => h('div', { class: `adm-stat ${cls}` }, h('b', {}, v), h('span', {}, l));
    return h('div', { class: 'adm-stats' },
      stat(String(c.available), 'libres'), stat(String(c.reserved), snap ? 'reservados sin pagar' : 'reservados', 'warn'), stat(String(c.paid), 'pagados', 'ok'),
      stat(peso(collected), 'recaudado', 'ok'), stat(peso(owed), snap ? 'sin pagar al cierre' : 'por cobrar', 'warn'));
  }

  function tabsBar() {
    const t = (id: typeof tab, label: string, hash: string) => h('button', { type: 'button', class: `adm-tab${tab === id ? ' on' : ''}`, 'aria-current': tab === id ? 'page' : null, onclick: () => go(hash) }, label);
    // Clientes (no reservas) que deben algo.
    const pending = byClient(data!.numbers.filter((n) => n.status === 'reserved').flatMap((n) => resOf(n.reservation_id) ?? [])).length;
    return h('div', { class: 'adm-tabs', role: 'navigation' },
      t('tablero', 'Tablero', '#numeros/tablero'),
      t('reservas', pending ? `Reservas · ${pending} por cobrar` : 'Reservas', '#numeros/reservas'),
      t('historial', 'Movimientos', '#numeros/historial'));
  }

  function paint() {
    if (!content || !content.isConnected) return;
    if (!data?.draw) { content.replaceChildren(emptyState()); return; }
    const warn = data.migrated ? null : h('div', { class: 'adm-err' }, 'Falta ejecutar la migración 0003 en Supabase (SQL Editor). Mientras tanto no se puede finalizar sorteos ni ver los ganadores y las estadísticas.');
    if (tab === 'lista') {
      content.replaceChildren(...[warn, h('div', { class: 'card' },
        h('h2', { style: 'margin-bottom:2px' }, 'Sorteos'),
        h('p', { class: 'hint' }, 'Elige un sorteo para ver su tablero, sus reservas y sus cobros.'),
        h('div', { class: 'actions wrap' }, btn('Nuevo sorteo', () => go('#numeros/sorteo/nuevo'), 'primary'), data.teamNumbers ? btn('WhatsApp del equipo', () => go('#numeros/whatsapp')) : null, btn('Actualizar', () => void refresh().then(() => say('Actualizado.')).catch((e) => say(e.message, false)))),
        ...drawsList())].filter(Boolean) as Node[]);
      return;
    }
    const body = tab === 'reservas' ? reservationsTab() : tab === 'historial' ? historyTab() : boardTab();
    const banner = data.migrated ? null : h('div', { class: 'adm-err' }, 'Falta ejecutar la migración 0003 en Supabase (SQL Editor). Mientras tanto no se puede finalizar sorteos ni ver los ganadores y las estadísticas.');
    content.replaceChildren(...[banner, headerCard(), statsRow(), searchBar(), tabsBar(), h('div', { class: 'card adm-body' }, body)].filter(Boolean) as Node[]);
  }

  /* ---------- Vista: crear / editar sorteo ---------- */
  function drawFormView(mode: string) {
    const editing = mode === 'editar' && data?.draw;
    const wrap = h('div');
    const render = (d: Partial<Draw>) => {
      const inp = (v: unknown, attrs: Record<string, unknown> = {}) => h('input', { value: v ?? '', ...attrs });
      const name = inp(d.name ?? '', { maxLength: 80, placeholder: 'Ej: Sorteo del 20 de diciembre' });
      const date = inp(d.draw_date ?? new Date().toISOString().slice(0, 10), { type: 'date' });
      const time = inp((d.draw_time ?? '').slice(0, 5), { type: 'time' });
      const pr = inp(d.price_per_number ?? 10000, { inputMode: 'numeric', placeholder: '10000' });
      const p1 = inp(d.prize_last2 ?? '', { maxLength: 120, placeholder: 'Ej: 200000 (vacío = no hay este premio)' });
      const p2 = inp(d.prize_first2 ?? '', { maxLength: 120, placeholder: 'Ej: 50000' });
      const p3 = inp(d.prize_middle2 ?? '', { maxLength: 120, placeholder: 'Ej: 50000' });
      const hold = inp(d.hold_minutes ?? 5, { inputMode: 'numeric' });
      const hrs = inp(d.reservation_hours ?? 24, { inputMode: 'numeric' }) as HTMLInputElement;
      // Vencimiento automático: en un sorteo nuevo arranca apagado; en uno existente, como esté (sin la migración 0008, encendido).
      const wasAuto = editing ? d.auto_release !== false : false;
      const auto = h('input', { type: 'checkbox', checked: wasAuto, role: 'switch', class: 'adm-switch-input' }) as HTMLInputElement;
      const autoState = h('b', {}, '');
      const autoHint = h('p', { class: 'hint', style: 'margin:6px 0 0' }, '');
      const autoChange = h('p', { class: 'adm-note-change', hidden: true }, '');
      const syncAuto = () => {
        autoState.textContent = auto.checked ? 'Activado' : 'Desactivado';
        autoHint.textContent = auto.checked
          ? 'Las reservas sin pagar se liberan solas pasado el tiempo que pongas abajo.'
          : 'Las reservas no vencen: un número solo queda libre cuando el equipo lo libera a mano (así siempre se sabe quién lo liberó).';
        hrs.disabled = !auto.checked;
        hrs.closest('label')?.classList.toggle('adm-off', !auto.checked);
        const changed = editing && auto.checked !== wasAuto;
        autoChange.hidden = !changed;
        autoChange.textContent = !changed ? '' : auto.checked
          ? 'Al guardar, las reservas sin pagar que ya existen en este sorteo empezarán a vencer: el tiempo cuenta desde ese momento.'
          : 'Al guardar, las reservas sin pagar que ya existen en este sorteo dejarán de vencer.';
      };
      auto.addEventListener('change', syncAuto);
      const autoSwitch = h('label', { class: 'adm-switch' }, auto, h('span', { class: 'adm-track', 'aria-hidden': 'true' }),
        h('span', { class: 'adm-switch-text' }, h('strong', {}, 'Vencimiento automático de reservas'), autoState));
      const max = inp(d.max_numbers_per_reservation ?? 10, { inputMode: 'numeric' });
      const unpaid = inp(d.max_unpaid_per_contact ?? 20, { inputMode: 'numeric' });
      const showCloses = data?.migrated !== false;
      const teamOptions = (chosen: string) => [h('option', { value: '' }, 'Elige un número…'), ...(data?.teamNumbers ?? []).map((t) => h('option', { value: t.id, selected: t.id === chosen }, `${t.label} · ${phoneText(t.phone)}`))];
      const team = data?.teamNumbers ? h('select', {}, ...teamOptions(d.team_number_id ?? '')) : null;
      // Administrar los números en una ventana: lo ya escrito en el formulario no se pierde.
      // Al cerrarla se actualizan las opciones y, si se agregó un número nuevo, queda elegido.
      const manageNumbers = () => {
        const before = new Set((data?.teamNumbers ?? []).map((t) => t.id)), chosen = team!.value;
        numbersDialog(() => {
          const added = (data?.teamNumbers ?? []).find((t) => !before.has(t.id));
          team!.replaceChildren(...teamOptions(added?.id ?? chosen));
        });
      };
      // Hora de Colombia (UTC-5, sin horario de verano) <-> el campo datetime-local
      const toLocal = (iso?: string | null) => (iso ? new Date(iso).toLocaleString('sv-SE', { timeZone: 'America/Bogota' }).replace(' ', 'T').slice(0, 16) : '');
      const closes = inp(toLocal(d.closes_at), { type: 'datetime-local' });
      const num = (el: HTMLInputElement) => Number(String(el.value).replace(/[^\d]/g, ''));
      wrap.replaceChildren(h('div', { class: 'card' },
        h('h2', {}, editing ? 'Editar sorteo' : 'Nuevo sorteo'),
        h('p', { class: 'hint' }, 'Se crea como borrador: no aparece en la web hasta que abras la venta.'),
        h('label', {}, 'Nombre', name),
        h('div', { class: 'row' }, h('label', {}, 'Fecha del sorteo', date), h('label', {}, 'Hora del sorteo (hora de Colombia, opcional)', time)),
        h('p', { class: 'hint', style: 'margin-top:-6px' }, 'Con la hora, la web muestra una cuenta regresiva hasta el sorteo. Sin hora, no se muestra cuenta regresiva.'),
        h('label', {}, 'Valor de cada número (COP)', pr),
        showCloses ? h('label', {}, 'Cierre automático de la venta (opcional, hora de Colombia)', closes) : null,
        showCloses ? h('p', { class: 'hint', style: 'margin-top:-6px' }, 'A esa hora la venta se cierra sola y la web deja de ofrecer el sorteo. Déjalo vacío para cerrarla tú.') : null,
        team ? h('label', {}, 'WhatsApp que recibe las reservas de la web', team) : null,
        team ? h('div', { class: 'actions', style: 'margin:-4px 0 12px' }, btn('Administrar números', manageNumbers, 'small')) : null,
        h('h3', {}, 'Premios'),
        h('p', { class: 'hint' }, 'Deja vacío el que no se juegue.'),
        h('div', { class: 'row' }, h('label', {}, 'Dos últimas cifras', p1), h('label', {}, 'Dos primeras cifras', p2)),
        h('label', {}, 'Dos del medio', p3),
        h('h3', {}, 'Reglas de la venta'),
        autoSwitch, autoHint, autoChange,
        h('div', { class: 'row' },
          h('label', {}, 'Minutos que se guarda la selección mientras el cliente llena sus datos', hold),
          h('label', {}, 'Horas que dura una reserva sin pagar antes de liberarse sola', hrs)),
        h('div', { class: 'row' },
          h('label', {}, 'Máximo de números por reserva', max),
          h('label', {}, 'Máximo de números sin pagar por cliente', unpaid)),
        kit.actions(async () => {
          if (team && !team.value) throw new Error('Elige a qué WhatsApp llegan las reservas.');
          const body = {
            teamNumberId: team ? team.value : undefined,
            id: editing ? d.id : undefined, name: name.value, date: date.value, price: num(pr),
            // Solo se manda si hay hora o si había una que se quiere quitar: así no falla antes de ejecutar la migración 0007.
            time: time.value || d.draw_time ? time.value : undefined,
            prizes: { last2: p1.value, first2: p2.value, middle2: p3.value },
            autoRelease: auto.checked,
            holdMinutes: num(hold), reservationHours: num(hrs), maxNumbers: num(max), maxUnpaid: num(unpaid),
            closesAt: showCloses ? (closes.value ? new Date(`${closes.value}:00-05:00`).toISOString() : '') : undefined,
          };
          const r = await api('/api/admin/numeros', { action: 'save_draw', ...body });
          drawId = r.id;
          if (r.timeSaved === false) say('Sorteo guardado, pero la hora NO: falta ejecutar la migración 0007 en Supabase (SQL Editor).', false);
          else if (r.autoSaved === false) say('Sorteo guardado, pero el vencimiento NO: falta ejecutar la migración 0008 en Supabase (SQL Editor).', false);
          else say(r.adjusted ? `Sorteo guardado. Se ajustó el vencimiento de ${r.adjusted} número(s) ya reservados.` : 'Sorteo guardado.');
          go('#numeros/tablero');
        }, '#numeros', 'Guardar sorteo')));
      syncAuto();
    };
    if (editing) render(data!.draw!); else render({});
    return [kit.back('#numeros', '← Volver a números y reservas'), wrap];
  }

  /* ---------- Entradas para admin.js ---------- */
  return {
    /** Texto de la tarjeta del inicio. */
    async summary(): Promise<string> {
      try {
        await load();
        if (!data?.draw) return 'Sin sorteo creado';
        const owed = data.numbers.filter((n) => n.status === 'reserved').length;
        const collected = data.numbers.reduce((s, n) => s + n.paid_amount, 0);
        const open = data.draws.filter((d) => d.status === 'open').length;
        return `${data.draw.name} · ${owed} por cobrar · ${peso(collected)} recaudado${open > 1 ? ` · ${open} sorteos abiertos` : ''}`;
      } catch (e) { return (e as Error).message; }
    },

    /** parts = hash completo dividido por "/", ej. ['numeros', 'reservas']. */
    async view(parts: string[]): Promise<Node[]> {
      clearInterval(pollTimer);
      const [, a, b] = parts;
      if (a === 'whatsapp') {
        try { await load(); } catch (e) { say((e as Error).message, false); }
        return numbersView();
      }
      if (a === 'sorteo') {
        if (!data) { try { await load(); } catch { /* el formulario de "nuevo" no lo necesita */ } }
        return drawFormView(b);
      }
      tab = a === 'tablero' ? 'tablero' : a === 'reservas' ? 'reservas' : a === 'historial' ? 'historial' : 'lista'; // sin más: la lista de sorteos
      content = h('div', {}, h('p', { class: 'hint' }, 'Cargando…'));
      load().then(paint).catch((e: Error) => content?.replaceChildren(h('div', { class: 'card' }, h('h2', {}, 'No se pudo cargar'), h('p', { class: 'hint' }, e.message))));
      // Reservas nuevas desde la web aparecen solas, sin tocar nada.
      pollTimer = window.setInterval(() => {
        if (!content?.isConnected) { clearInterval(pollTimer); return; }
        if (document.hidden || document.querySelector('dialog[open]') || document.activeElement?.matches('input, select, textarea')) return;
        void load().then(paint).catch(() => {});
      }, 15_000);
      return [tab === 'lista' ? kit.back('#') : kit.back('#numeros', '← Todos los sorteos'), content];
    },
  };
}
