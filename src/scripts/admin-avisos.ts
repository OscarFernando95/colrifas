// Avisos de reservas nuevas en el panel /admin: cada reserva hecha en la web lanza una notificación del navegador
// (y el mensaje de siempre abajo en la pantalla). Funciona mientras el panel siga abierto, aunque sea en otra pestaña.

interface Aviso { id: string; code: string; name: string; drawId: string; drawName: string; numbers: number[] }

const EVERY_MS = 15_000;
const SEEN_KEY = 'adm_avisos_vistos';

const app = document.querySelector('#app');
const button = document.querySelector<HTMLButtonElement>('#avisos');
if (app && button) init(button);

function init(button: HTMLButtonElement) {
  const statusEl = document.querySelector<HTMLElement>('#status')!;
  let statusTimer = 0;
  const say = (msg: string, ok = true) => {
    statusEl.textContent = msg;
    statusEl.className = ok ? 'ok' : 'bad';
    clearTimeout(statusTimer);
    statusTimer = window.setTimeout(() => (statusEl.className = ''), 8000);
  };

  // Lo ya avisado se recuerda en este navegador: así una recarga no repite, y lo que llegó con el panel cerrado sí avisa.
  let memory: string[] | null = null;
  const readSeen = (): string[] | null => {
    try { const v = localStorage.getItem(SEEN_KEY); return v ? JSON.parse(v) : memory; } catch { return memory; }
  };
  const writeSeen = (ids: string[]) => {
    memory = ids.slice(0, 200);
    try { localStorage.setItem(SEEN_KEY, JSON.stringify(memory)); } catch { /* sin almacenamiento */ }
  };

  /* ---------- Permiso ---------- */
  const supported = 'Notification' in window;
  function paintButton() {
    button.hidden = !supported;
    if (!supported) return;
    const p = Notification.permission;
    button.textContent = p === 'granted' ? '🔔 Avisos activos' : p === 'denied' ? '🔕 Avisos bloqueados' : '🔔 Activar avisos';
  }

  /** false si este navegador no deja mostrarla (los de celular Android, por ejemplo). */
  function notify(title: string, body: string, tag: string, onClick?: () => void): boolean {
    if (!supported || Notification.permission !== 'granted') return false;
    try {
      const n = new Notification(title, { body, tag, icon: '/favicon.png' });
      n.onclick = () => { window.focus(); onClick?.(); n.close(); };
      return true;
    } catch {
      return false;
    }
  }
  const test = () => {
    if (notify('Avisos activados', 'Así se verá cada reserva nueva. Deja el panel abierto.', 'prueba')) {
      say('Te envié un aviso de prueba. Si no lo ves, activa las notificaciones del navegador en el computador.');
    } else {
      say('Este navegador no permite avisos. Abre el panel en un computador.', false);
    }
  };

  button.addEventListener('click', async () => {
    if (Notification.permission === 'denied') return say('Las notificaciones están bloqueadas. Permítelas desde el candado junto a la dirección de la página.', false);
    if (Notification.permission === 'default') await Notification.requestPermission();
    paintButton();
    if (Notification.permission === 'granted') test();
  });
  paintButton();

  /** Abre la pestaña de reservas del sorteo al que pertenece la que se tocó. */
  function openDraw(drawId: string) {
    try { sessionStorage.setItem('adm_draw', drawId); } catch { /* sin almacenamiento */ }
    window.dispatchEvent(new CustomEvent('adm:sorteo', { detail: drawId }));
    if (location.hash === '#numeros/reservas') window.dispatchEvent(new HashChangeEvent('hashchange'));
    else location.hash = '#numeros/reservas';
  }

  /* ---------- Revisar ---------- */
  const describe = (r: Aviso) => `${r.name} · ${r.numbers.length === 1 ? 'número' : 'números'} ${r.numbers.map((n) => String(n).padStart(2, '0')).join(', ')} · ${r.drawName}`;
  let timer = 0, busy = false;

  async function check() {
    if (busy) return;
    busy = true;
    try {
      const res = await fetch('/api/admin/avisos', { cache: 'no-store' });
      if (res.status === 401) {
        clearInterval(timer);
        notify('Se cerró la sesión del panel', 'Vuelve a entrar para seguir recibiendo avisos.', 'sesion');
        say('La sesión venció. Recarga la página y vuelve a entrar para seguir recibiendo avisos.', false);
        return;
      }
      if (!res.ok) return;
      const { reservations } = (await res.json()) as { reservations: Aviso[] };
      const seen = readSeen();
      // La primera vez no se avisa de lo que ya estaba: solo se anota.
      if (!seen) return writeSeen(reservations.map((r) => r.id));
      const fresh = reservations.filter((r) => !seen.includes(r.id)).reverse(); // de la más antigua a la más nueva
      if (!fresh.length) return;
      writeSeen([...fresh.map((r) => r.id), ...seen]);
      // Sin números ya no hay nada que atender (se liberó antes de que la viéramos).
      const live = fresh.filter((r) => r.numbers.length);
      if (!live.length) return;
      for (const r of live) notify(`Nueva reserva ${r.code}`, describe(r), r.id, () => openDraw(r.drawId));
      say(live.length === 1 ? `Nueva reserva ${live[0].code} de ${live[0].name}.` : `${live.length} reservas nuevas desde la web.`);
    } catch {
      /* sin conexión: se intenta en la siguiente vuelta */
    } finally {
      busy = false;
    }
  }

  // También con la pestaña oculta: ahí es cuando más sirve el aviso (el navegador puede espaciarlo hasta un minuto).
  timer = window.setInterval(() => void check(), EVERY_MS);
  void check();
}
