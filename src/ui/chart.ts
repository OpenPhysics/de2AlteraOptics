/** Minimal multi-series strip chart on a canvas (no dependencies). */

export interface Series {
  key: string;
  label: string;
  color: string;
  dashed?: boolean;
}

export interface Point {
  t: number; // seconds since start
  values: Record<string, number>;
}

const MAX_POINTS = 600;

export class StripChart {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private points: Point[] = [];
  series: Series[];
  log = false;

  constructor(canvas: HTMLCanvasElement, series: Series[]) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D not available');
    this.ctx = ctx;
    this.series = series;
    new ResizeObserver(() => this.draw()).observe(canvas);
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () =>
      this.draw()
    );
  }

  push(p: Point): void {
    this.points.push(p);
    if (this.points.length > MAX_POINTS) this.points.shift();
    this.draw();
  }

  clear(): void {
    this.points = [];
    this.draw();
  }

  draw(): void {
    const { canvas, ctx } = this;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (w === 0 || h === 0) return;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const css = getComputedStyle(document.documentElement);
    const grid = css.getPropertyValue('--grid').trim();
    const text = css.getPropertyValue('--muted').trim();
    const pad = { l: 52, r: 8, t: 6, b: 20 };
    const pw = w - pad.l - pad.r;
    const ph = h - pad.t - pad.b;
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillStyle = text;
    ctx.strokeStyle = grid;
    ctx.lineWidth = 1;

    const pts = this.points;
    if (pts.length === 0) {
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('Waiting for data…', w / 2, h / 2);
      return;
    }

    // ---- y scale
    let yMax = 0;
    let yMinPos = Number.POSITIVE_INFINITY;
    for (const p of pts) {
      for (const s of this.series) {
        const v = p.values[s.key] ?? 0;
        yMax = Math.max(yMax, v);
        if (v > 0) yMinPos = Math.min(yMinPos, v);
      }
    }
    let ticks: number[];
    let y: (v: number) => number;
    if (this.log) {
      const hi = Math.ceil(Math.log10(Math.max(yMax, 1)));
      let lo = Math.floor(Math.log10(Number.isFinite(yMinPos) ? yMinPos : 0.1));
      if (hi - lo < 1) lo = hi - 1;
      const span = hi - lo;
      y = (v) =>
        pad.t + ph - ((Math.log10(Math.max(v, 10 ** lo)) - lo) / span) * ph;
      const step = Math.max(1, Math.ceil(span / 6));
      ticks = [];
      for (let e = lo; e <= hi; e += step) ticks.push(10 ** e);
    } else {
      const step = niceStep((yMax || 1) / 4);
      const top = Math.max(step, Math.ceil((yMax * 1.05) / step) * step);
      y = (v) => pad.t + ph - (v / top) * ph;
      ticks = [];
      for (let v = 0; v <= top + step / 2; v += step) ticks.push(v);
    }

    // ---- x scale: seconds before the newest point
    const tEnd = pts.at(-1)?.t ?? 0;
    const tStart = Math.min(pts[0]?.t ?? 0, tEnd - 10);
    const x = (t: number) => pad.l + ((t - tStart) / (tEnd - tStart)) * pw;

    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (const v of ticks) {
      const yy = Math.round(y(v)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(pad.l, yy);
      ctx.lineTo(w - pad.r, yy);
      ctx.stroke();
      ctx.fillText(formatTick(v), pad.l - 6, yy);
    }

    ctx.textBaseline = 'top';
    const span = tEnd - tStart;
    const xStep = niceStep(span / 5);
    for (let ago = 0; ago <= span + 1e-9; ago += xStep) {
      const xx = x(tEnd - ago);
      if (xx < pad.l + 16) continue; // keep clear of the y labels
      ctx.textAlign = ago === 0 ? 'right' : 'center';
      ctx.fillText(ago === 0 ? 'now' : `−${formatAgo(ago)}`, xx, h - pad.b + 5);
    }

    // ---- series
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    for (const s of this.series) {
      ctx.strokeStyle = s.color;
      ctx.setLineDash(s.dashed ? [5, 4] : []);
      ctx.beginPath();
      let pen = false;
      for (const p of pts) {
        const v = p.values[s.key];
        if (v === undefined || (this.log && v <= 0)) {
          pen = false;
          continue;
        }
        if (pen) ctx.lineTo(x(p.t), y(v));
        else ctx.moveTo(x(p.t), y(v));
        pen = true;
      }
      ctx.stroke();
      // mark the newest value
      const lastV = pts.at(-1)?.values[s.key];
      if (!s.dashed && lastV !== undefined && (!this.log || lastV > 0)) {
        ctx.fillStyle = s.color;
        ctx.beginPath();
        ctx.arc(x(tEnd), y(lastV), 3, 0, 2 * Math.PI);
        ctx.fill();
      }
    }
    ctx.setLineDash([]);
  }
}

function formatAgo(s: number): string {
  if (s >= 120) return `${Math.round(s / 60)} min`;
  return `${Math.round(s)} s`;
}

/** Smallest 1/2/2.5/5 x 10^n step that is >= v. */
function niceStep(v: number): number {
  if (v <= 0) return 1;
  const exp = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) {
    if (v <= m * exp) return m * exp;
  }
  return 10 * exp;
}

/** Compact axis labels: 0, 0.01, 2.5, 500, 1k, 2.5k, 15k, 1M. */
export function formatTick(v: number): string {
  if (v === 0) return '0';
  const a = Math.abs(v);
  const trim = (x: number) => String(Number(x.toPrecision(3)));
  if (a >= 1e6) return `${trim(v / 1e6)}M`;
  if (a >= 1e3) return `${trim(v / 1e3)}k`;
  return trim(v);
}

export function formatNumber(v: number): string {
  if (!Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  if (a >= 1e6) return `${(v / 1e6).toFixed(2)} M`;
  if (a >= 1e4) return `${(v / 1e3).toFixed(1)} k`;
  if (a >= 100) return v.toFixed(0);
  if (a >= 10) return v.toFixed(1);
  if (a >= 1 || a === 0) return v.toFixed(2);
  if (a >= 0.01) return v.toFixed(3);
  return v.toExponential(1);
}
