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
  prizes: Record<PrizeKey, string>; holdMinutes: number; reservationHours: number; maxNumbers: number; closesAt: string | null; teamPhone: string | null;
}
interface Reservation { code: string; numbers: number[]; total: number; expiresAt: string; name: string; contact: string; teamPhone: string | null }

const root = document.querySelector<HTMLElement>('[data-numeros]');
if (root) init(root);

const pad = (n: number) => String(n).padStart(2, '0');
const peso = (n: number) => `$${n.toLocaleString('es-CO')}`;
const list = (nums: number[]) => nums.map(pad).join(', ');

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

  let draw: DrawInfo | null = null;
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

  /* ---------- Mostrar / ocultar la sección según haya sorteo abierto ---------- */
  function setDrawInfo(d: DrawInfo) {
    q('[data-n-date]').textContent = fmtDate(d.date);
    q('[data-n-price]').textContent = peso(d.price);
    q('[data-n-max]').textContent = String(d.maxNumbers);
    // Hora de cierre automático (si el equipo definió una)
    const closes = q('[data-n-closes-wrap]');
    closes.hidden = !d.closesAt;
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

  /* ---------- Pintar ---------- */
  type Kind = 'available' | 'mine' | 'pending' | 'taken';
  const kindOf = (n: number): Kind => {
    if (selected.has(n)) return 'mine';
    const c = cells[n];
    if (c.state === 'available' || c.mine) return 'available';
    return c.state === 'held' ? 'pending' : 'taken';
  };
  const LABEL: Record<Kind, string> = { available: 'disponible', mine: 'elegido por ti', pending: 'lo está eligiendo otra persona', taken: 'no disponible' };
  let chipKey = '';

  function render() {
    tiles.forEach((t, n) => {
      const k = kindOf(n);
      if (t.dataset.s !== k) {
        t.dataset.s = k;
        t.setAttribute('aria-pressed', String(k === 'mine'));
        t.setAttribute('aria-label', `Número ${pad(n)}, ${LABEL[k]}`);
        if (k === 'pending' || k === 'taken') t.setAttribute('aria-disabled', 'true'); else t.removeAttribute('aria-disabled');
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
    const on = selected.size > 0 && inView && !modal.open;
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
        const res = await fetch('/api/numeros', { headers: { 'x-token': token }, cache: 'no-store' });
        if (!res.ok) return;
        apply(await res.json());
      } catch { /* sin conexión: se conserva lo último que se vio */ }
    })().finally(() => {
      loading = null;
      if (loadQueued) { loadQueued = false; void load(); }
    });
    return loading;
  }

  function apply(data: { now: string; draw: DrawInfo | null; numbers: { n: number; state: State; mine: boolean; heldUntil: string | null }[] }) {
    if (!data.draw) {
      if (draw) { draw = null; hideSection(); toast('Este sorteo ya cerró.'); }
      return;
    }
    if (data.now) offset = Date.parse(data.now) - Date.now();
    if (!draw || draw.id !== data.draw.id) { draw = data.draw; setDrawInfo(draw); } else draw = data.draw;
    for (const r of data.numbers) cells[r.n] = { state: r.state, mine: r.mine, until: r.heldUntil ? Date.parse(r.heldUntil) - offset : null };

    // Con cambios míos en camino no se pisa mi selección; si no, el servidor manda (y así se recupera al recargar).
    if (!dirty && !syncing) {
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
        const want = [...selected].sort((a, b) => a - b);
        try {
          const r = await post('/api/numeros/retener', { token, numbers: want });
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
    if (!selected.size || !draw) return;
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
    modal.showModal();
    document.documentElement.classList.add('numeros-modal');
    updateBar();
    scheduleSync(0); // renueva el tiempo guardado: desde aquí hay un lapso completo para llenar los datos
    if (!nameIn.value) nameIn.focus();
  }
  continueBtns.forEach((b) => b.addEventListener('click', openModal));
  modal.addEventListener('close', () => {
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
    if (!draw) return;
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
      const r = await post('/api/numeros/reservar', { token, numbers: nums, name, contact, consent: true });
      if (!r.ok) {
        setLoading(false);
        if (r.status === 409) { modal.close(); toast(r.data?.error ?? 'Tu selección cambió. Elige de nuevo.'); selected = new Set(); render(); void load(); return; }
        return showErr(r.data?.error ?? 'No se pudo reservar. Inténtalo de nuevo.');
      }
      last = { code: r.data.code, numbers: r.data.numbers, total: r.data.total, expiresAt: r.data.expiresAt, name, contact, teamPhone: r.data.teamPhone ?? null };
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
    `🧾 *Reserva:* ${r.code}\n` +
    `🎫 *Números:* ${list(r.numbers)}\n` +
    `📋 *Sorteo:* ${draw?.name ?? ''}${draw ? ` · ${fmtDate(draw.date)}` : ''}\n` +
    `💰 *Total:* ${peso(r.total)}\n` +
    `👤 *Nombre:* ${r.name}\n` +
    `📱 *Contacto:* ${r.contact}\n\n` +
    `¿Me indican cómo hago el pago? 🙌`;

  function showDone(r: Reservation) {
    form.hidden = true;
    done.hidden = false;
    q('[data-n-code]').textContent = r.code;
    q('[data-n-done-nums]').textContent = list(r.numbers);
    q('[data-n-done-total]').textContent = peso(r.total);
    const hours = draw?.reservationHours ?? 24;
    const span = hours % 24 === 0 ? `${hours / 24} ${hours === 24 ? 'día' : 'días'}` : `${hours} horas`;
    const link = q<HTMLAnchorElement>('[data-n-wa]');
    const label = q('[data-n-wa-label]');
    const to = r.teamPhone || team; // el número elegido para el sorteo; si no tiene, el general de site.ts
    if (to) {
      link.href = `https://wa.me/${to}?text=${encodeURIComponent(messageFor(r))}`;
      label.textContent = 'Enviar por WhatsApp';
      q('[data-n-done-note]').textContent = `Envíanos tu reserva por WhatsApp y te indicamos cómo pagar. Tus números quedan guardados por ${span}.`;
    } else {
      // Aún sin WhatsApp del equipo: se copia la reserva y se envía en el grupo.
      link.href = group;
      label.textContent = 'Abrir el grupo de WhatsApp';
      q('[data-n-done-note]').textContent = `Copia tu reserva y envíala en el grupo para que te indiquen cómo pagar. Tus números quedan guardados por ${span}.`;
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
