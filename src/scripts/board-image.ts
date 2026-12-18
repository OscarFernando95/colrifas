// Imagen de la tabla de un sorteo para compartir por WhatsApp. Mismo diseño que la app Android (ImageExportUtil.kt):
// fondo negro, encabezado con el logo, los disponibles en gris con su cifra y los ocupados tapados en dorado.
// No lleva nombres ni datos de nadie. Se dibuja en el navegador, sin pasar por el servidor.

export interface BoardImageOptions {
  company: string;
  name: string;
  /** Ya con formato, por ejemplo "20 de diciembre de 2026". */
  dateLabel: string;
  price: number;
  /** Líneas ya armadas, por ejemplo "2 Primeras: $50.000". */
  prizes: string[];
  /** Números 0–99 que ya no están libres. */
  taken: Set<number>;
  logoUrl: string;
}

const GOLD = '#D4AF37', GOLD_LIGHT = '#F3E5AB';
const FONT = `"Helvetica Neue", Helvetica, Arial, sans-serif`;
const COLUMNS = 10, CELL = 120, PAD = 14, RADIUS = 24;

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

async function loadLogo(url: string): Promise<HTMLImageElement | null> {
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } catch {
    return null; // sin logo la imagen sale igual
  }
}

export async function renderBoardImage(o: BoardImageOptions): Promise<Blob> {
  const hasPrizes = o.prizes.length > 0;
  const width = COLUMNS * CELL, gridHeight = 10 * CELL;
  const headerHeight = hasPrizes ? 460 : 410, legendHeight = 140;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = headerHeight + gridHeight + legendHeight;
  const ctx = canvas.getContext('2d')!;
  const text = (s: string, x: number, y: number, size: number, color: string, weight: string, spacing: number, align: CanvasTextAlign = 'center') => {
    ctx.font = `${weight} ${size}px ${FONT}`;
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.textBaseline = 'alphabetic';
    // letterSpacing no existe en navegadores antiguos: ahí el texto sale sin separación, sin romperse.
    (ctx as unknown as { letterSpacing: string }).letterSpacing = `${spacing}px`;
    ctx.fillText(s, x, y);
  };

  // Encabezado
  const bg = ctx.createLinearGradient(0, 0, width, headerHeight);
  bg.addColorStop(0, '#050505');
  bg.addColorStop(1, '#151515');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, headerHeight);
  const accent = ctx.createLinearGradient(0, 0, width, 0);
  accent.addColorStop(0, GOLD);
  accent.addColorStop(1, GOLD_LIGHT);
  ctx.fillStyle = accent;
  ctx.fillRect(0, headerHeight - 4, width, 4);

  let logoBottom = 0;
  const logo = await loadLogo(o.logoUrl);
  if (logo) {
    const w = 140, h = (logo.naturalHeight / logo.naturalWidth) * w;
    ctx.drawImage(logo, (width - w) / 2, 20, w, h);
    logoBottom = h + 10;
  }
  const y0 = 20 + logoBottom;
  text(o.company.toUpperCase(), width / 2, y0 + 40, 42, '#fff', '700', 6.7);
  ctx.strokeStyle = 'rgba(212,175,55,.4)';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(width * 0.2, y0 + 65);
  ctx.lineTo(width * 0.8, y0 + 65);
  ctx.stroke();
  text(o.name, width / 2, y0 + 110, 32, GOLD, '700', 1.3);
  text(`SORTEO: ${o.dateLabel}`, width / 2, y0 + 155, 24, '#999', '300', 2);
  let y = y0 + 155;
  if (hasPrizes) {
    y = y0 + 200;
    text(`PREMIOS: ${o.prizes.join('  |  ')}`, width / 2, y, 21, GOLD, '300', 0.8);
  }
  const price = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 }).format(o.price);
  text(`VALOR POR NÚMERO: ${price}`, width / 2, y + 45, 26, '#fff', '700', 1.5);

  // Tabla
  ctx.fillStyle = '#080808';
  ctx.fillRect(0, headerHeight, width, gridHeight);
  for (let n = 0; n < 100; n++) {
    const x = (n % COLUMNS) * CELL + PAD, top = headerHeight + Math.floor(n / COLUMNS) * CELL + PAD, size = CELL - PAD * 2;
    roundRect(ctx, x, top, size, size, RADIUS);
    if (o.taken.has(n)) {
      ctx.fillStyle = GOLD;
      ctx.fill();
    } else {
      ctx.fillStyle = '#1E1E1E';
      ctx.fill();
      ctx.strokeStyle = '#444';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.font = `700 34px ${FONT}`;
      ctx.fillStyle = '#fff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      (ctx as unknown as { letterSpacing: string }).letterSpacing = '0px';
      ctx.fillText(String(n).padStart(2, '0'), x + size / 2, top + size / 2 + 2);
    }
  }

  // Leyenda
  const footer = headerHeight + gridHeight;
  ctx.fillStyle = '#050505';
  ctx.fillRect(0, footer, width, legendHeight);
  const box = 28, legendY = footer + 50;
  const legend = (x: number, label: string, taken: boolean) => {
    roundRect(ctx, x, legendY, box, box, 6);
    ctx.fillStyle = taken ? GOLD : '#1E1E1E';
    ctx.fill();
    if (!taken) { ctx.strokeStyle = '#444'; ctx.lineWidth = 2; ctx.stroke(); }
    text(label, x + box + 12, legendY + 22, 22, '#999', '300', 1.1, 'left');
  };
  legend(width * 0.2, 'Disponible', false);
  legend(width * 0.6, 'No Disponible', true);

  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('No se pudo crear la imagen.'))), 'image/png'));
}
