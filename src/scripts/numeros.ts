// "Elige tus números": el visitante toca números, el servidor los retiene unos minutos (para que nadie más los tome),
// y al dar sus datos se convierten en una reserva y se pasa a WhatsApp. El servidor es la autoridad: aquí solo se
// muestra su estado y se piden cambios. Ver src/pages/api/numeros/* y supabase/migrations/0001_numeros.sql.
import { ScrollTrigger } from 'gsap/ScrollTrigger';
import { PRIZE_KEYS, PRIZE_LABELS, type PrizeKey } from '../lib/content';
import { contactError, handleOf, isUsername, normalize } from '../lib/contact';
import { fmtDate, money } from '../lib/format';

type State = 'available' | 'held' | 'reserved' | 'paid';
interface Cell { state: State; mine: boolean; until: number | null }
interface DrawInfo {
  id: string; name: string; date: string; price: number;
  prizes: Record<PrizeKey, string>; holdMinutes: number; reservationHours: number; autoRelease: boolean; maxNumbers: number; closesAt: string | null; teamPhone: string | null; drawAt: string | null;
  /** true: se puede elegir números. false: venta cerrada, el sorteo sigue en curso. */
  saleOpen: boolean;
}
interface Reservation { code: string; numbers: number[]; total: number; expiresAt: string; name: string; contact: string; teamPhone: string | null; drawName: string; drawDate: string }

const root = document.querySelector<HTMLElement>('[data-numeros]');
if (root) init(root);

const pad = (n: number) => String(n).padStart(2, '0');
const peso = (n: number) => `$${n.toLocaleString('es-CO')}`;
const list = (nums: number[]) => nums.map(pad).join(', ');
const shortDate = (iso: string) => new Intl.DateTimeFormat('es-CO', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(`${iso}T00:00:00Z`));
const LEAD_OPEN = 'Toca los que quieras. Se te guardan unos minutos mientras terminas y luego te escribimos por WhatsApp para el pago.';

let memToken = '';
function visitorToken(): string {
  const make = () => Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) => b.toString(16).padStart(2, '0')).join('');
  try {
    let t = localStorage.getItem('colrifas_visitor');
    if (!t || t.length < 16) { t = make(); localStorage.setItem('colrifas_visitor', t); }
    return t;
  } catch {
    return (memToken ||= make());
  }
}

function init(root: HTMLElement) {
  const q = <T extends HTMLElement>(sel: string) => root.querySelector<T>(sel)!;
  const tiles = Array.from(root.querySelectorAll<HTMLButtonElement>('.tile'));
  const grid = q('[data-n-grid]');
  const chipsEl = q('[data-n-chips]'), emptyEl = q('[data-n-empty]'), calcEl = q('[data-n-calc]'), timerEl = q('[data-n-timer]');
  const continueBtns = [q<HTMLButtonElement>('[data-n-continue]'), q<HTMLButtonElement>('[data-n-bar-btn]')];
  const bar = q('[data-n-bar]'), toastEl = q('[data-n-toast]');
  const modal = q<HTMLDialogElement>('[data-n-modal]');
  const form = q<HTMLFormElement>('[data-n-view="form"]'), done = q('[data-n-view="done"]');
  // WhatsApp del equipo: si lo escribieron sin indicativo (10 dígitos), se asume Colombia (57).
  const teamDigits = (root.dataset.team ?? '').replace(/\D/g, '');
  const team = teamDigits.length === 10 ? `57${teamDigits}` : teamDigits;
  const group = root.dataset.group ?? '';
  const token = visitorToken();
  const ctaLinks = document.querySelectorAll<HTMLElement>('[data-numeros-cta]');

  const badgeEl = q('[data-n-badge]'), titleEl = q('[data-n-title]'), leadEl = q('[data-n-lead]');
  const closedEl = q('[data-n-closed]'), drawsEl = q('[data-n-draws]');
  q<HTMLAnchorElement>('[data-n-group]').href = root.dataset.group ?? '#';
  const ctaLabels = document.querySelectorAll<HTMLElement>('[data-cta-label]');

  let draw: DrawInfo | null = null;
  let draws: DrawInfo[] = []; // todos los sorteos visibles (con venta abierta o cerrada)
  const cells: Cell[] = Array.from({ length: 100 }, () => ({ state: 'available', mine: false, until: null }));
  let selected = new Set<number>();
  let offset = 0; // hora del servidor − hora de este equipo
  let inView = false;
  let last: Reservation | null = null;

  /* ---------- Avisos ---------- */
  let toastTimer = 0;
  const toast = (msg: string) => {
    toastEl.textContent = msg;
    toastEl.classList.add('is-on');
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toastEl.classList.remove('is-on'), 4200);
  };

  /* ---------- Cuenta regresiva hasta la hora del sorteo ---------- */
  const countEl = q('[data-n-count]'), gridEl = q('[data-c-grid]'), liveEl = q('[data-c-live]');
  const eyebrowEl = q('[data-c-eyebrow]'), whenEl = q('[data-c-when]'), hourEl = q('[data-c-hour]');
  const unitEls = Object.fromEntries((['d', 'h', 'm', 's'] as const).map((k) => [k, q(`[data-c-v="${k}"]`)]));
  const secBar = q('[data-u="s"]');
  const AFTER_MS = 12 * 3_600_000; // pasadas 12 horas sin que el equipo cierre el sorteo, el aviso de "en juego" ya sobra
  let dueAt = 0, shownText = '';
  const day = (ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota' }).format(ms);

  function setCountdown(d: DrawInfo) {
    dueAt = d.drawAt ? Date.parse(d.drawAt) : 0;
    shownText = '';
    if (dueAt) {
      const f = new Intl.DateTimeFormat('es-CO', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'America/Bogota' }).format(dueAt);
      const h = new Intl.DateTimeFormat('es-CO', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Bogota' }).format(dueAt);
      whenEl.textContent = `${f.charAt(0).toUpperCase()}${f.slice(1)}`;
      hourEl.textContent = h;
    }
    tickCountdown();
  }
  function tickCountdown() {
    const now = Date.now() + offset;
    const left = dueAt - now;
    if (!dueAt || left < -AFTER_MS) { countEl.hidden = true; return; }
    countEl.hidden = false;
    const over = left <= 0;
    gridEl.hidden = over;
    liveEl.hidden = !over;
    countEl.classList.toggle('is-low', !over && left < 3_600_000);
    eyebrowEl.textContent = over ? 'Sorteo en juego' : day(now) === day(dueAt) ? '¡Hoy se juega!' : 'Faltan para el sorteo';
    if (over) return;
    const s = Math.floor(left / 1000);
    const v = { d: Math.floor(s / 86400), h: Math.floor((s % 86400) / 3600), m: Math.floor((s % 3600) / 60), s: s % 60 };
    for (const k of ['d', 'h', 'm', 's'] as const) {
      const text = pad(v[k]);
      const el = unitEls[k];
      if (el.textContent !== text) {
        el.textContent = text;
        el.classList.remove('tick');
        void el.offsetWidth; // reinicia la animación aunque el cambio sea consecutivo
        el.classList.add('tick');
      }
    }
    secBar.style.setProperty('--p', `${(v.s / 59) * 100}%`);
    // Para lectores de pantalla: una frase por minuto, no un anuncio cada segundo.
    const phrase = `Faltan ${v.d} días, ${v.h} horas y ${v.m} minutos para el sorteo.`;
    if (phrase !== shownText) { shownText = phrase; gridEl.setAttribute('aria-label', phrase); }
  }
  window.setInterval(() => { if (!root!.hidden) tickCountdown(); }, 1000);

  /* ---------- Mostrar / ocultar la sección según haya sorteo abierto ---------- */
  /** Textos y aspecto según el sorteo esté vendiendo o con la venta cerrada. */
  function setMode(d: DrawInfo) {
    const open = d.saleOpen;
    root!.classList.toggle('is-closed', !open);
    badgeEl.textContent = open ? 'Sorteo abierto' : 'Venta cerrada';
    titleEl.textContent = open ? 'Elige tus números.' : 'Sorteo en curso.';
    leadEl.textContent = open
      ? (draws.length > 1 ? 'Hay varios sorteos abiertos: escoge uno y toca los números que quieras. Se te guardan unos minutos mientras terminas y luego te escribimos por WhatsApp para el pago.' : LEAD_OPEN)
      : 'Ya no se pueden elegir números, pero el sorteo sigue en pie. Mira cómo va el tablero y espera el resultado.';
    closedEl.hidden = open;
    root!.querySelectorAll<HTMLElement>('[data-leg="open"]').forEach((li) => (li.hidden = !open));
    root!.querySelectorAll<HTMLElement>('[data-leg="closed"]').forEach((li) => (li.hidden = open));
    q('[data-n-closed-text]').textContent = `El sorteo del ${fmtDate(d.date)} sigue en curso. Los números ocupados ya tienen dueño; el resultado se publicará aquí y en el grupo de WhatsApp.`;
    const passed = d.closesAt && Date.parse(d.closesAt) <= Date.now() + offset;
    q('[data-n-closed-date]').textContent = !open && passed
      ? `La venta cerró el ${new Intl.DateTimeFormat('es-CO', { weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit', timeZone: 'America/Bogota' }).format(new Date(d.closesAt!))}.`
      : '';
    // El botón del inicio: si ningún sorteo vende ahora, ya no invita a "elegir".
    const anyOpen = draws.some((x) => x.saleOpen);
    ctaLabels.forEach((el) => (el.textContent = anyOpen ? 'Elige tus números' : 'Ver el sorteo en curso'));
  }

  let drawSig = '';
  function setDrawInfo(d: DrawInfo) {
    const sig = JSON.stringify([d, draws.map((x) => [x.id, x.saleOpen])]);
    if (sig === drawSig) return;
    drawSig = sig;
    setMode(d);
    setCountdown(d);
    q('[data-n-date]').textContent = fmtDate(d.date);
    q('[data-n-price]').textContent = peso(d.price);
    q('[data-n-max]').textContent = String(d.maxNumbers);
    // Hora de cierre automático (si el equipo definió una)
    const closes = q('[data-n-closes-wrap]');
    closes.hidden = !d.closesAt || !d.saleOpen;
    if (d.closesAt) {
      q('[data-n-closes]').textContent = new Intl.DateTimeFormat('es-CO', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'America/Bogota' }).format(new Date(d.closesAt));
    }
    const prizes = q('[data-n-prizes]');
    prizes.replaceChildren();
    for (const k of PRIZE_KEYS) {
      if (!d.prizes[k]) continue;
      const li = document.createElement('li');
      li.append(`${PRIZE_LABELS[k]} `);
      const s = document.createElement('strong');
      s.textContent = money(d.prizes[k]);
      li.append(s);
      prizes.append(li);
    }
  }
  function showSection() {
    if (!root!.hidden) return;
    root!.hidden = false;
    root!.classList.add('is-live', 'is-intro');
    ctaLinks.forEach((a) => (a.hidden = false));
    // Con un sorteo abierto, la tarjeta antigua de "Próximo sorteo" sobra: diría datos distintos a los de aquí.
    document.querySelectorAll<HTMLElement>('[data-upcoming]').forEach((el) => (el.style.display = 'none'));
    // La sección empuja hacia abajo al resto: las animaciones de scroll deben recalcular sus posiciones.
    requestAnimationFrame(() => requestAnimationFrame(() => { try { ScrollTrigger.refresh(); } catch { /* sin movimiento */ } }));
    window.setTimeout(() => root!.classList.remove('is-intro'), 2400);
  }
  function hideSection() {
    if (modal.open) modal.close();
    root!.hidden = true;
    root!.classList.remove('is-live', 'is-intro');
    ctaLinks.forEach((a) => (a.hidden = true));
    document.querySelectorAll<HTMLElement>('[data-upcoming]').forEach((el) => (el.style.display = ''));
    selected = new Set();
    requestAnimationFrame(() => { try { ScrollTrigger.refresh(); } catch { /* sin movimiento */ } });
  }

  /* ---------- Selector de sorteos (solo si hay más de uno) ---------- */
  let tabsSig = '';
  function renderDrawTabs() {
    const sig = draws.map((d) => `${d.id}|${d.name}|${d.saleOpen}|${d.price}|${d.id === draw?.id}`).join(';');
    if (sig === tabsSig) return;
    tabsSig = sig;
    drawsEl.hidden = draws.length < 2;
    drawsEl.replaceChildren(...draws.map((d) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.id = d.id;
      b.setAttribute('aria-pressed', String(d.id === draw?.id));
      const name = document.createElement('b');
      name.textContent = d.name;
      const sub = document.createElement('small');
      sub.textContent = `${shortDate(d.date)} · ${d.saleOpen ? `${peso(d.price)} por número` : 'Venta cerrada'}`;
      b.append(name, sub);
      return b;
    }));
  }
  drawsEl.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-id]');
    if (b) chooseDraw(b.dataset.id!);
  });
  /** Vacía la selección y lo pendiente de enviar. `chipKey` se invalida para que el resumen vuelva a dibujarse vacío. */
  function resetSelection() {
    clearTimeout(syncTimer);
    dirty = false;
    selected = new Set();
    chipKey = '\u0000';
  }
  function chooseDraw(id: string) {
    const next = draws.find((d) => d.id === id);
    if (!next || !draw || next.id === draw.id || modal.open) return;
    // Al irse de un sorteo se sueltan los números que tenía retenidos ahí.
    if (draw.saleOpen && selected.size) void post('/api/numeros/retener', { draw: draw.id, token, numbers: [] });
    resetSelection();
    draw = next;
    for (let n = 0; n < 100; n++) cells[n] = { state: 'available', mine: false, until: null };
    root!.classList.add('is-switching');
    setDrawInfo(next);
    renderDrawTabs();
    render();
    void load();
  }

  /* ---------- Pintar ---------- */
  type Kind = 'available' | 'mine' | 'pending' | 'taken' | 'idle';
  const kindOf = (n: number): Kind => {
    if (draw && !draw.saleOpen) { const c = cells[n]; return c.state === 'reserved' || c.state === 'paid' ? 'taken' : 'idle'; }
    if (selected.has(n)) return 'mine';
    const c = cells[n];
    if (c.state === 'available' || c.mine) return 'available';
    return c.state === 'held' ? 'pending' : 'taken';
  };
  const LABEL: Record<Kind, string> = { available: 'disponible', mine: 'elegido por ti', pending: 'lo está eligiendo otra persona', taken: 'no disponible', idle: 'sin vender' };
  let chipKey = '';

  function render() {
    tiles.forEach((t, n) => {
      const k = kindOf(n);
      if (t.dataset.s !== k) {
        t.dataset.s = k;
        t.setAttribute('aria-pressed', String(k === 'mine'));
        t.setAttribute('aria-label', `Número ${pad(n)}, ${LABEL[k]}`);
        if (k === 'pending' || k === 'taken' || k === 'idle') t.setAttribute('aria-disabled', 'true'); else t.removeAttribute('aria-disabled');
      }
    });

    const nums = [...selected].sort((a, b) => a - b);
    const price = draw?.price ?? 0;
    const key = nums.join(',');
    if (key !== chipKey) {
      chipKey = key;
      chipsEl.replaceChildren(...nums.map((n) => {
        const li = document.createElement('li');
        const b = document.createElement('button');
        b.type = 'button';
        b.dataset.rm = String(n);
        b.setAttribute('aria-label', `Quitar el número ${pad(n)}`);
        b.append(pad(n));
        b.insertAdjacentHTML('beforeend', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>');
        li.append(b);
        return li;
      }));
    }
    const has = nums.length > 0;
    emptyEl.hidden = has;
    calcEl.hidden = !has;
    q('[data-n-line]').textContent = `${nums.length} ${nums.length === 1 ? 'número' : 'números'} × ${peso(price)}`;
    q('[data-n-total]').textContent = peso(nums.length * price);
    q('[data-n-bar-count]').textContent = `${nums.length} ${nums.length === 1 ? 'número' : 'números'}`;
    q('[data-n-bar-total]').textContent = peso(nums.length * price);
    continueBtns.forEach((b) => { b.disabled = !has; });
    updateBar();
    tick();
  }

  function updateBar() {
    const on = selected.size > 0 && inView && !modal.open && !!draw?.saleOpen;
    bar.classList.toggle('is-on', on);
    bar.setAttribute('aria-hidden', String(!on));
    continueBtns[1].tabIndex = on ? 0 : -1;
    document.documentElement.classList.toggle('has-numbers-bar', on && window.matchMedia('(max-width: 959px)').matches);
  }

  /* ---------- Cronómetro de la selección ---------- */
  function tick() {
    // El vencimiento más próximo entre mis números ya confirmados por el servidor.
    const mine = [...selected].map((n) => cells[n]).filter((c) => c.mine && c.until !== null).map((c) => c.until as number);
    if (!selected.size || !mine.length) { timerEl.hidden = true; return; }
    const left = Math.min(...mine) - (Date.now() + offset);
    timerEl.hidden = false;
    if (left <= 0) { q('[data-n-clock]').textContent = '00:00'; void load(); return; }
    const s = Math.ceil(left / 1000);
    q('[data-n-clock]').textContent = `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
    timerEl.classList.toggle('low', s <= 60);
  }
  window.setInterval(() => { if (!root.hidden) tick(); }, 1000);

  /* ---------- Hablar con el servidor ---------- */
  async function post(path: string, body: unknown) {
    const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }

  // Si ya hay una lectura en camino, se pide otra al terminar: la que va en camino pudo salir antes del último cambio.
  let loading: Promise<void> | null = null, loadQueued = false;
  function load(): Promise<void> {
    if (loading) { loadQueued = true; return loading; }
    loading = (async () => {
      try {
        const res = await fetch(`/api/numeros${draw ? `?draw=${draw.id}` : ''}`, { headers: { 'x-token': token }, cache: 'no-store' });
        if (!res.ok) return;
        apply(await res.json());
      } catch { /* sin conexión: se conserva lo último que se vio */ }
    })().finally(() => {
      loading = null;
      if (loadQueued) { loadQueued = false; void load(); }
    });
    return loading;
  }

  function apply(data: { now: string; draw: DrawInfo | null; draws?: DrawInfo[]; numbers: { n: number; state: State; mine: boolean; heldUntil: string | null }[] }) {
    if (!data.draw) {
      if (draw) { draw = null; draws = []; hideSection(); toast('Este sorteo ya cerró.'); }
      return;
    }
    if (data.now) offset = Date.parse(data.now) - Date.now();
    const prev = draw, next = data.draw;
    draws = data.draws?.length ? data.draws : [next];
    if (prev && prev.id !== next.id) {
      // El sorteo que estaba viendo dejó de mostrarse (se finalizó o se ocultó).
      toast('Ese sorteo ya no está disponible. Te mostramos otro.');
      resetSelection();
    } else if (prev && prev.saleOpen && !next.saleOpen) {
      if (modal.open) modal.close();
      toast('La venta de este sorteo se cerró.');
      resetSelection();
    }
    draw = next;
    setDrawInfo(next);
    renderDrawTabs();
    root!.classList.remove('is-switching');
    for (const r of data.numbers) cells[r.n] = { state: r.state, mine: r.mine, until: r.heldUntil ? Date.parse(r.heldUntil) - offset : null };

    // Con cambios míos en camino no se pisa mi selección; si no, el servidor manda (y así se recupera al recargar).
    if (next.saleOpen && !dirty && !syncing) {
      const mine = new Set(cells.flatMap((c, n) => (c.mine ? [n] : [])));
      const lostSome = [...selected].some((n) => !mine.has(n));
      if (lostSome && !modal.open) toast('Se venció el tiempo de algunos números. Elígelos de nuevo.');
      selected = mine;
    }
    showSection();
    render();
  }

  /* ---------- Sincronizar la selección (una sola petición a la vez) ---------- */
  let dirty = false, syncing = false, syncTimer = 0;
  let syncRun: Promise<void> | null = null;

  function scheduleSync(delay = 300) {
    dirty = true;
    clearTimeout(syncTimer);
    syncTimer = window.setTimeout(() => void sync(), delay);
  }
  function sync(): Promise<void> {
    if (syncRun) return syncRun;
    syncing = true;
    syncRun = (async () => {
      while (dirty) {
        dirty = false;
        const d = draw;
        if (!d?.saleOpen) break;
        const want = [...selected].sort((a, b) => a - b);
        try {
          const r = await post('/api/numeros/retener', { draw: d.id, token, numbers: want });
          if (draw?.id !== d.id) break; // cambió de sorteo mientras tanto: esa respuesta ya no aplica
          if (!r.ok) { toast(r.data?.error ?? 'No se pudo guardar tu selección.'); dirty = false; break; }
          if (!dirty) {
            const held: number[] = r.data.held ?? [];
            const lost = want.filter((n) => !held.includes(n));
            lost.forEach((n) => selected.delete(n));
            if (lost.length) toast(lost.length === 1 ? `El ${pad(lost[0])} ya lo tiene otra persona.` : `Los números ${list(lost)} ya los tiene otra persona.`);
            render();
          }
        } catch {
          toast('Sin conexión. Revisa tu internet e inténtalo de nuevo.');
          dirty = false;
          break;
        }
      }
    })().finally(() => {
      syncing = false;
      syncRun = null;
      if (dirty) void sync(); else void load();
    });
    return syncRun;
  }

  /* ---------- Tocar números ---------- */
  function toggle(n: number) {
    if (!draw) return;
    if (!draw.saleOpen) { toast('La venta de este sorteo está cerrada.'); return; }
    const k = kindOf(n);
    if (k === 'pending' || k === 'taken') {
      toast(k === 'pending' ? `El ${pad(n)} lo está eligiendo otra persona. Si lo suelta, quedará libre.` : `El ${pad(n)} ya no está disponible.`);
      return;
    }
    if (selected.has(n)) selected.delete(n);
    else {
      if (selected.size >= draw.maxNumbers) { toast(`Puedes elegir hasta ${draw.maxNumbers} números por reserva.`); return; }
      selected.add(n);
    }
    render();
    scheduleSync();
  }
  grid.addEventListener('click', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLButtonElement>('.tile');
    if (t) toggle(Number(t.dataset.n));
  });
  chipsEl.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-rm]');
    if (b) { selected.delete(Number(b.dataset.rm)); render(); scheduleSync(); }
  });

  // Flechas del teclado dentro de la grilla (un solo número en el orden de tabulación)
  grid.addEventListener('keydown', (e) => {
    const cur = (e.target as HTMLElement).closest<HTMLButtonElement>('.tile');
    if (!cur) return;
    const cols = getComputedStyle(grid).gridTemplateColumns.split(' ').length;
    const n = Number(cur.dataset.n);
    const next = { ArrowRight: n + 1, ArrowLeft: n - 1, ArrowDown: n + cols, ArrowUp: n - cols, Home: 0, End: 99 }[e.key];
    if (next === undefined || next < 0 || next > 99) return;
    e.preventDefault();
    tiles.forEach((t) => (t.tabIndex = -1));
    tiles[next].tabIndex = 0;
    tiles[next].focus();
  });
  grid.addEventListener('focusin', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLButtonElement>('.tile');
    if (!t) return;
    tiles.forEach((x) => (x.tabIndex = -1));
    t.tabIndex = 0;
  });

  /* ---------- Ventana de reserva ---------- */
  const err = q('[data-n-error]'), hint = q('[data-n-hint]');
  const nameIn = form.elements.namedItem('name') as HTMLInputElement;
  const contactIn = form.elements.namedItem('contact') as HTMLInputElement;
  const consentIn = form.elements.namedItem('consent') as HTMLInputElement;
  const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const HINT = 'El número donde te escribimos por WhatsApp.';

  const showErr = (msg: string) => { err.textContent = msg; err.hidden = !msg; };
  const setLoading = (on: boolean) => { submit.classList.toggle('is-loading', on); submit.disabled = on; };

  function openModal() {
    if (!selected.size || !draw?.saleOpen) return;
    showErr('');
    form.hidden = false;
    done.hidden = true;
    setLoading(false);
    const sum = q('[data-n-sum]');
    sum.replaceChildren();
    const nums = [...selected].sort((a, b) => a - b);
    sum.append('Números ');
    const b = document.createElement('b');
    b.textContent = list(nums);
    sum.append(b, ` · Total `);
    const t = document.createElement('b');
    t.textContent = peso(nums.length * draw.price);
    sum.append(t);
    // Con WhatsApp del equipo, reservar y abrir el chat es un solo paso: el botón lo dice.
    q('[data-n-submit-label]').textContent = draw.teamPhone || team ? 'Reservar y enviar por WhatsApp' : 'Reservar mis números';
    modal.showModal();
    document.documentElement.classList.add('numeros-modal');
    updateBar();
    scheduleSync(0); // renueva el tiempo guardado: desde aquí hay un lapso completo para llenar los datos
    if (!nameIn.value) nameIn.focus();
  }
  continueBtns.forEach((b) => b.addEventListener('click', openModal));
  modal.addEventListener('close', () => {
    clearTimeout(waTimer); // si cierra enseguida, no se le saca de la página
    document.documentElement.classList.remove('numeros-modal');
    updateBar();
    void load();
  });
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.close(); });
  q('[data-n-close]').addEventListener('click', () => modal.close());
  q('[data-n-done-close]').addEventListener('click', () => modal.close());

  contactIn.addEventListener('input', () => {
    const v = contactIn.value.trim();
    contactIn.removeAttribute('aria-invalid');
    hint.classList.remove('bad');
    hint.textContent = isUsername(v) && handleOf(v) ? `Usuario de WhatsApp: te escribimos a wa.me/${handleOf(v)}` : HINT;
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!draw?.saleOpen) return;
    const d = draw;
    showErr('');
    const name = nameIn.value.trim().replace(/\s+/g, ' ');
    const contact = normalize(contactIn.value);
    const bad = contactError(contact);
    if (name.length < 2) { nameIn.setAttribute('aria-invalid', 'true'); nameIn.focus(); return showErr('Escribe tu nombre (mínimo 2 letras).'); }
    nameIn.removeAttribute('aria-invalid');
    if (bad) {
      contactIn.setAttribute('aria-invalid', 'true');
      hint.textContent = bad;
      hint.classList.add('bad');
      contactIn.focus();
      return;
    }
    if (!consentIn.checked) return showErr('Para continuar debes autorizar el uso de tus datos.');

    setLoading(true);
    try {
      if (dirty || syncing) await sync(); // lo último que tocó ya debe estar en el servidor
      const nums = [...selected].sort((a, b) => a - b);
      if (!nums.length) { modal.close(); return; }
      const r = await post('/api/numeros/reservar', { draw: d.id, token, numbers: nums, name, contact, consent: true });
      if (!r.ok) {
        setLoading(false);
        if (r.status === 409) { modal.close(); toast(r.data?.error ?? 'Tu selección cambió. Elige de nuevo.'); selected = new Set(); render(); void load(); return; }
        return showErr(r.data?.error ?? 'No se pudo reservar. Inténtalo de nuevo.');
      }
      last = { code: r.data.code, numbers: r.data.numbers, total: r.data.total, expiresAt: r.data.expiresAt, name, contact, teamPhone: r.data.teamPhone ?? null, drawName: d.name, drawDate: d.date };
      selected = new Set();
      render();
      showDone(last);
      void load();
    } catch {
      setLoading(false);
      showErr('Sin conexión. Revisa tu internet e inténtalo de nuevo.');
    }
  });

  /* ---------- Reserva hecha: paso a WhatsApp ---------- */
  const messageFor = (r: Reservation) =>
    `Hola 👋, quiero confirmar mi reserva en COLRIFAS.\n\n` +
    `🔖 *Reserva:* ${r.code}\n` +
    `🎫 *Números:* ${list(r.numbers)}\n` +
    `📋 *Sorteo:* ${r.drawName} · ${fmtDate(r.drawDate)}\n` +
    `💰 *Total:* ${peso(r.total)}\n` +
    `👤 *Nombre:* ${r.name}\n` +
    `📱 *Contacto:* ${r.contact}\n\n` +
    `¿Me indican cómo hago el pago? 🙌`;

  let waTimer = 0;
  q('[data-n-wa]').addEventListener('click', () => clearTimeout(waTimer)); // ya lo abrió a mano

  function showDone(r: Reservation) {
    form.hidden = true;
    done.hidden = false;
    q('[data-n-code]').textContent = r.code;
    q('[data-n-done-nums]').textContent = list(r.numbers);
    q('[data-n-done-total]').textContent = peso(r.total);
    const hours = draw?.reservationHours ?? 24;
    // Sin vencimiento automático no se promete un plazo: se dice solo que quedan guardados.
    const span = hours % 24 === 0 ? `${hours / 24} ${hours === 24 ? 'día' : 'días'}` : `${hours} horas`;
    const kept = draw?.autoRelease === false ? 'Tus números quedan guardados.' : `Tus números quedan guardados por ${span}.`;
    const link = q<HTMLAnchorElement>('[data-n-wa]');
    const label = q('[data-n-wa-label]');
    const to = r.teamPhone || team; // el número elegido para el sorteo; si no tiene, el general de site.ts
    if (to) {
      // api.whatsapp.com/send y no wa.me: wa.me cambia cada emoji por "�" al redirigir; este enlace los conserva.
      link.href = `https://api.whatsapp.com/send?phone=${to}&text=${encodeURIComponent(messageFor(r))}`;
      label.textContent = 'Enviar por WhatsApp';
      q('[data-n-done-note]').textContent = `Falta un paso: envía el mensaje en WhatsApp y te indicamos cómo pagar. Si no se abrió solo, toca el botón. ${kept}`;
      // Se abre solo, en esta misma pestaña: una ventana nueva después de esperar al servidor la bloquean los navegadores.
      // La pausa deja ver que la reserva quedó hecha.
      waTimer = window.setTimeout(() => { window.location.href = link.href; }, 900);
    } else {
      // Aún sin WhatsApp del equipo: se copia la reserva y se envía en el grupo.
      link.href = group;
      label.textContent = 'Abrir el grupo de WhatsApp';
      q('[data-n-done-note]').textContent = `Copia tu reserva y envíala en el grupo para que te indiquen cómo pagar. ${kept}`;
    }
    panelScrollTop();
  }
  const panelScrollTop = () => modal.querySelector('.panel')?.scrollTo({ top: 0 });

  q('[data-n-copy]').addEventListener('click', async () => {
    if (!last) return;
    const text = messageFor(last);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.append(ta); ta.select();
      try { document.execCommand('copy'); } catch { /* sin permiso */ }
      ta.remove();
    }
    toast('Reserva copiada. Pégala en WhatsApp.');
  });

  /* ---------- Actualización periódica ---------- */
  new IntersectionObserver(([en]) => { inView = en.isIntersecting; updateBar(); if (inView) void load(); }, { threshold: 0.05 }).observe(root);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void load(); });
  const loop = async () => {
    if (!document.hidden) await load();
    window.setTimeout(loop, !draw ? 60_000 : inView || modal.open ? 6_000 : 20_000);
  };
  void loop();
}
