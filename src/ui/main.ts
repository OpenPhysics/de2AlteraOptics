import {
  CHANNELS,
  type Channel,
  type ChannelMap,
  DEFAULT_CHANNEL_MAP,
  THREE_DETECTOR_EXTRA,
  TWO_DETECTOR,
  isCoincidence,
  mapCounts,
} from '../de2/channels.ts';
import {
  COUNTERS_PER_PACKET,
  DEFAULT_PACKET_PERIOD_S,
} from '../de2/protocol.ts';
import {
  type Block,
  BlockIntegrator,
  accidentalRate,
  calibrateWindowNs,
  heraldedG2,
  rate,
} from '../de2/stats.ts';
import {
  BridgeSource,
  type PacketMsg,
  SimulatorSource,
  type Source,
  type StatusMsg,
  WebSerialSource,
  webSerialSupported,
} from '../de2/sources.ts';
import { type Series, StripChart, formatNumber } from './chart.ts';

// --- settings (persisted per browser) ---------------------------------------

interface Settings {
  packetsPerBlock: number;
  windowNs: number;
  three: boolean;
  log: boolean;
  map: ChannelMap;
}

const STORAGE_KEY = 'de2-optics.settings';
const DEFAULTS: Settings = {
  packetsPerBlock: 10,
  windowNs: 1.3,
  three: false,
  log: false,
  map: { ...DEFAULT_CHANNEL_MAP },
};

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const s = JSON.parse(raw) as Partial<Settings>;
      return { ...DEFAULTS, ...s, map: { ...DEFAULTS.map, ...s.map } };
    }
  } catch {
    /* storage unavailable */
  }
  return structuredClone(DEFAULTS);
}

function saveSettings(): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    /* storage unavailable */
  }
}

const settings = loadSettings();

// --- DOM helpers ---------------------------------------------------------------

function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} missing`);
  return el as T;
}

function el(tag: string, cls?: string, text?: string): HTMLElement {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

const cssColor = (ch: Channel) =>
  getComputedStyle(document.documentElement)
    .getPropertyValue(`--c-${ch}`)
    .trim();

// --- tiles --------------------------------------------------------------------

interface Tile {
  root: HTMLElement;
  num: HTMLElement;
  meta: HTMLElement;
  chips: HTMLElement;
}

const tiles = new Map<string, Tile>();
/** Grid order: singles (+ g2) on the first row, coincidences on the second. */
const TILE_ORDER = ['A', 'B', 'C', 'g2', 'AB', 'AC', 'BC', 'ABC'] as const;

function makeTile(key: string, name: string, kind: string, unit: string): Tile {
  const root = el('article', 'tile');
  root.style.setProperty('--tile-c', `var(--c-${key})`);
  const head = el('header');
  head.append(el('span', 'name', name), el('span', 'kind', kind));
  const value = el('div', 'value');
  const num = el('span', 'num', '—');
  value.append(num, el('span', 'unit', unit));
  const meta = el('div', 'meta', '\u00a0');
  const chips = el('div', 'chips');
  root.append(head, value, meta, chips);
  return { root, num, meta, chips };
}

function buildTiles(): void {
  const host = $('tiles');
  for (const key of TILE_ORDER) {
    const tile =
      key === 'g2'
        ? makeTile('g2', 'g⁽²⁾(0)', 'heralded by A', '')
        : makeTile(
            key,
            key,
            isCoincidence(key) ? 'coincidence' : 'single',
            '/s'
          );
    tiles.set(key, tile);
    host.append(tile.root);
  }
  applyVisibility();
}

function setChips(t: Tile, chips: { text: string; good?: boolean }[]): void {
  t.chips.replaceChildren(
    ...chips.map((c) => el('span', c.good ? 'chip good' : 'chip', c.text))
  );
}

function visibleChannels(): Channel[] {
  return settings.three
    ? [...TWO_DETECTOR, ...THREE_DETECTOR_EXTRA]
    : [...TWO_DETECTOR];
}

function applyVisibility(): void {
  const vis = new Set<string>(visibleChannels());
  if (settings.three) vis.add('g2');
  for (const [key, tile] of tiles) tile.root.hidden = !vis.has(key);
  $('tiles').style.setProperty('--cols', settings.three ? '4' : '3');
  singlesChart.series = seriesFor(
    ['A', 'B', 'C'].filter((c) => vis.has(c)) as Channel[],
    false
  );
  coincChart.series = [
    ...seriesFor(
      ['AB', 'AC', 'BC', 'ABC'].filter((c) => vis.has(c)) as Channel[],
      false
    ),
    ...seriesFor(['AB', 'AC'].filter((c) => vis.has(c)) as Channel[], true),
  ];
  renderLegend($('legend-singles'), singlesChart.series);
  renderLegend($('legend-coinc'), coincChart.series);
  singlesChart.draw();
  coincChart.draw();
}

function seriesFor(chs: Channel[], acc: boolean): Series[] {
  return chs.map((ch) => {
    const s: Series = {
      key: acc ? `${ch}_acc` : ch,
      label: acc ? `${ch} acc.` : ch,
      color: cssColor(ch),
    };
    if (acc) s.dashed = true;
    return s;
  });
}

function renderLegend(host: HTMLElement, series: Series[]): void {
  host.replaceChildren(
    ...series.map((s) => {
      const item = el('span', 'item');
      const sw = el('span', s.dashed ? 'swatch dashed' : 'swatch');
      sw.style.borderColor = s.color;
      item.append(sw, document.createTextNode(s.label));
      return item;
    })
  );
}

// --- analysis of one block ----------------------------------------------------

interface Analysis {
  T: number;
  n: Record<Channel, number>;
  r: Record<Channel, number>;
  acc: Partial<Record<Channel, number>>;
}

function analyse(block: Block): Analysis {
  const T = block.packets * DEFAULT_PACKET_PERIOD_S;
  const n = mapCounts(block.sums, settings.map);
  const r = {} as Record<Channel, number>;
  for (const ch of CHANNELS) r[ch] = rate(n[ch], T).value;
  const dt = settings.windowNs;
  const acc: Partial<Record<Channel, number>> = {
    AB: accidentalRate(r.A, r.B, dt),
    AC: accidentalRate(r.A, r.C, dt),
    BC: accidentalRate(r.B, r.C, dt),
    // dominant accidental triples: a true double plus a random third
    ABC: (r.AB * r.C + r.AC * r.B + r.BC * r.A) * dt * 1e-9,
  };
  return { T, n, r, acc };
}

let last: Analysis | null = null;

function renderTiles(a: Analysis): void {
  for (const ch of CHANNELS) {
    const tile = tiles.get(ch);
    if (!tile) continue;
    const { value, sigma } = rate(a.n[ch], a.T);
    tile.num.textContent = formatNumber(value);
    tile.meta.textContent = `± ${formatNumber(sigma)} /s · N = ${a.n[ch].toLocaleString()} in ${a.T.toFixed(1)} s`;
    const acc = a.acc[ch];
    if (acc !== undefined) {
      const car = acc > 0 ? value / acc : Number.NaN;
      setChips(tile, [
        { text: `accidentals ${formatNumber(acc)} /s` },
        { text: `CAR ${formatNumber(car)}`, good: car > 10 },
      ]);
    }
  }
  const g2 = tiles.get('g2');
  if (g2) {
    const g = heraldedG2(a.n.A, a.n.AB, a.n.AC, a.n.ABC);
    const ok = Number.isFinite(g.value) && Number.isFinite(g.sigma);
    g2.num.textContent = ok ? g.value.toFixed(3) : '—';
    g2.meta.textContent = ok
      ? `± ${g.sigma.toFixed(3)} · N_A·N_ABC / (N_AB·N_AC)`
      : 'needs AB and AC coincidences';
    if (ok && g.sigma > 0) {
      const k = (1 - g.value) / g.sigma;
      setChips(g2, [
        k > 3
          ? { text: `${k.toFixed(1)}σ below 1: nonclassical`, good: true }
          : { text: 'classical light: g⁽²⁾ ≥ 1' },
      ]);
    } else setChips(g2, []);
  }
}

// --- raw table ----------------------------------------------------------------

const rawCells: {
  value: HTMLElement;
  rate: HTMLElement;
  select: HTMLSelectElement;
}[] = [];

function buildRawTable(): void {
  const body = $('raw-rows');
  for (let i = 0; i < COUNTERS_PER_PACKET; i++) {
    const tr = document.createElement('tr');
    const value = el('td', 'num', '—');
    const rateCell = el('td', 'num', '—');
    const select = document.createElement('select');
    select.setAttribute('aria-label', `Channel for counter ${i}`);
    select.append(new Option('(unused)', ''));
    for (const ch of CHANNELS) select.append(new Option(ch, ch));
    select.addEventListener('change', () => {
      const ch = select.value as Channel | '';
      // one channel per counter: unmap whatever was here, then move ch here
      for (const c of CHANNELS) {
        if (settings.map[c] === i && c !== ch) settings.map[c] = -1;
      }
      if (ch) settings.map[ch] = i;
      saveSettings();
      syncRawSelects();
    });
    const sel = document.createElement('td');
    sel.append(select);
    tr.append(el('td', 'num', String(i)), value, rateCell, sel);
    body.append(tr);
    rawCells.push({ value, rate: rateCell, select });
  }
  syncRawSelects();
}

function syncRawSelects(): void {
  rawCells.forEach((cell, i) => {
    const ch = CHANNELS.find((c) => settings.map[c] === i);
    cell.select.value = ch ?? '';
  });
}

// --- recording ----------------------------------------------------------------

interface Row {
  iso: string;
  elapsed: number;
  T: number;
  windowNs: number;
  mapped: Record<Channel, number>;
  raw: number[];
}

let recording = false;
let rows: Row[] = [];
let recordStart = 0;

function toCsv(data: Row[]): string {
  const head = [
    'time_iso',
    'elapsed_s',
    'integration_s',
    'window_ns',
    ...CHANNELS.map((c) => `N_${c}`),
    ...Array.from({ length: COUNTERS_PER_PACKET }, (_, i) => `raw${i}`),
  ];
  const lines = data.map((r) =>
    [
      r.iso,
      r.elapsed.toFixed(2),
      r.T.toFixed(2),
      r.windowNs,
      ...CHANNELS.map((c) => r.mapped[c]),
      ...r.raw,
    ].join(',')
  );
  return `${[head.join(','), ...lines].join('\n')}\n`;
}

function download(): void {
  const blob = new Blob([toCsv(rows)], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `de2-coincidences-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// --- wiring -------------------------------------------------------------------

const singlesChart = new StripChart($<HTMLCanvasElement>('chart-singles'), []);
const coincChart = new StripChart($<HTMLCanvasElement>('chart-coinc'), []);
const integrator = new BlockIntegrator(settings.packetsPerBlock);
const t0 = Date.now();
let paused = false;

buildTiles();
buildRawTable();

const integration = $<HTMLSelectElement>('integration');
integration.value = String(settings.packetsPerBlock);
integration.addEventListener('change', () => {
  settings.packetsPerBlock = Number(integration.value);
  integrator.packetsPerBlock = settings.packetsPerBlock;
  integrator.reset();
  saveSettings();
});

const windowInput = $<HTMLInputElement>('window');
windowInput.value = String(settings.windowNs);
windowInput.addEventListener('change', () => {
  const v = Number(windowInput.value);
  if (Number.isFinite(v) && v >= 0) {
    settings.windowNs = v;
    saveSettings();
    if (last) renderTiles(analyseAgain(last));
  }
});

function analyseAgain(a: Analysis): Analysis {
  // recompute accidentals with the new window from the last block's counts
  const raw = new Array<number>(COUNTERS_PER_PACKET).fill(0);
  for (const ch of CHANNELS) {
    const idx = settings.map[ch];
    if (idx >= 0) raw[idx] = a.n[ch];
  }
  return analyse({
    packets: Math.round(a.T / DEFAULT_PACKET_PERIOD_S),
    sums: raw,
    endedAt: Date.now(),
  });
}

$('calibrate').addEventListener('click', () => {
  if (!last) return;
  const dt = calibrateWindowNs(last.r.A, last.r.B, last.r.AB);
  if (!Number.isFinite(dt)) return;
  settings.windowNs = Number(dt.toFixed(3));
  windowInput.value = String(settings.windowNs);
  saveSettings();
  renderTiles(analyseAgain(last));
});

const three = $<HTMLInputElement>('three');
three.checked = settings.three;
three.addEventListener('change', () => {
  settings.three = three.checked;
  saveSettings();
  applyVisibility();
});

const logToggle = $<HTMLInputElement>('log');
logToggle.checked = settings.log;
function applyLog(): void {
  singlesChart.log = coincChart.log = settings.log;
  singlesChart.draw();
  coincChart.draw();
}
logToggle.addEventListener('change', () => {
  settings.log = logToggle.checked;
  saveSettings();
  applyLog();
});
applyLog();

const rawDialog = $<HTMLDialogElement>('raw-dialog');
$('open-raw').addEventListener('click', () => rawDialog.showModal());
$('close-raw').addEventListener('click', () => rawDialog.close());
rawDialog.addEventListener('click', (ev) => {
  if (ev.target === rawDialog) rawDialog.close(); // backdrop click
});

const pauseBtn = $<HTMLButtonElement>('pause');
pauseBtn.addEventListener('click', () => {
  paused = !paused;
  pauseBtn.textContent = paused ? 'Resume' : 'Pause';
  pauseBtn.classList.toggle('active', paused);
  integrator.reset();
});

const recordBtn = $<HTMLButtonElement>('record');
const downloadBtn = $<HTMLButtonElement>('download');
const recInfo = $('rec-info');
recordBtn.addEventListener('click', () => {
  recording = !recording;
  if (recording) {
    rows = [];
    recordStart = Date.now();
  }
  recordBtn.textContent = recording ? '■ Stop' : '● Record';
  recordBtn.classList.toggle('rec', recording);
  downloadBtn.disabled = recording || rows.length === 0;
  updateRecInfo();
});
downloadBtn.addEventListener('click', download);

function updateRecInfo(): void {
  recInfo.textContent =
    recording || rows.length
      ? `${recording ? 'Recording' : 'Recorded'}: ${rows.length} rows`
      : '';
}

$('clear').addEventListener('click', () => {
  singlesChart.clear();
  coincChart.clear();
});

$('reset-map').addEventListener('click', () => {
  settings.map = { ...DEFAULT_CHANNEL_MAP };
  saveSettings();
  syncRawSelects();
});

const progress = $('progress');
const hex = $('hex');
const status = $('status');

function onBlock(block: Block): void {
  const a = analyse(block);
  last = a;
  renderTiles(a);
  block.sums.forEach((s, i) => {
    const cell = rawCells[i];
    if (cell) cell.rate.textContent = formatNumber(s / a.T);
  });
  const t = (block.endedAt - t0) / 1000;
  const values: Record<string, number> = { ...a.r };
  for (const [ch, v] of Object.entries(a.acc)) values[`${ch}_acc`] = v;
  singlesChart.push({ t, values });
  coincChart.push({ t, values });
  if (recording) {
    rows.push({
      iso: new Date(block.endedAt).toISOString(),
      elapsed: (block.endedAt - recordStart) / 1000,
      T: a.T,
      windowNs: settings.windowNs,
      mapped: a.n,
      raw: block.sums,
    });
    updateRecInfo();
  }
}

function setStatus(
  kind: 'ok' | 'warn' | 'err',
  text: string,
  detail = text
): void {
  status.className = `pill ${kind}`;
  status.textContent = text;
  status.title = detail;
}

function onPacket(p: PacketMsg): void {
  p.c.forEach((v, i) => {
    const cell = rawCells[i];
    if (cell) cell.value.textContent = v.toLocaleString();
  });
  hex.textContent = p.hex;
  if (paused) return;
  const block = integrator.add(p.c, p.t);
  progress.style.width = `${(block ? 1 : integrator.progress) * 100}%`;
  if (block) onBlock(block);
}

const SOURCE_NAMES: Record<string, string> = {
  serial: 'bridge',
  simulator: 'simulator',
  webserial: 'Web Serial',
};

function onStatus(s: StatusMsg): void {
  const via = SOURCE_NAMES[s.source] ?? s.source;
  const where = `${s.device} @ ${s.baud} baud`;
  if (s.error) setStatus('err', s.error);
  else if (!s.open) setStatus('warn', `Opening ${where}…`);
  else if (!s.receiving)
    setStatus('warn', `Port open, no data · ${via}`, where);
  else {
    const bad = s.dropped ? ` · ${s.dropped} bad` : '';
    setStatus(
      s.source === 'simulator' ? 'warn' : 'ok',
      s.source === 'simulator'
        ? `Simulated data · ${s.packets.toLocaleString()} packets`
        : `Receiving · ${via} · ${s.packets.toLocaleString()} packets${bad}`,
      `${via}: ${where}, ${s.packets} packets, ${s.dropped} bad`
    );
  }
}

// --- data source selection ------------------------------------------------------

const isLocalHost = ['localhost', '127.0.0.1', '[::1]'].includes(
  location.hostname
);
/** Served by the bridge or Vite → same origin; hosted (Pages) → localhost. */
const DEFAULT_BRIDGE_URL = isLocalHost ? '' : 'http://localhost:8787';

// Hosted page: Web Serial is the no-install path. Dev server: use its bridge.
const DEFAULT_SOURCE =
  !isLocalHost && webSerialSupported() ? 'webserial' : 'bridge';
let sourceKind = loadPref('source', DEFAULT_SOURCE) as
  | 'bridge'
  | 'webserial'
  | 'sim';
let bridgeUrl = loadPref('bridgeUrl', DEFAULT_BRIDGE_URL);
let current: Source | null = null;

function loadPref(key: string, fallback: string): string {
  try {
    return localStorage.getItem(`de2-optics.${key}`) ?? fallback;
  } catch {
    return fallback;
  }
}

function savePref(key: string, value: string): void {
  try {
    localStorage.setItem(`de2-optics.${key}`, value);
  } catch {
    /* storage unavailable */
  }
}

const sourceSelect = $<HTMLSelectElement>('source');
const bridgeInput = $<HTMLInputElement>('bridge-url');
const connectBtn = $<HTMLButtonElement>('connect');

if (!webSerialSupported()) {
  const opt = sourceSelect.querySelector<HTMLOptionElement>(
    'option[value="webserial"]'
  );
  if (opt) {
    opt.disabled = true;
    opt.textContent += ' — Chrome/Edge only';
  }
  if (sourceKind === 'webserial') sourceKind = 'bridge';
}
sourceSelect.value = sourceKind;
bridgeInput.value = bridgeUrl;

function syncSourceUi(): void {
  // on the dev server / bridge itself the stream is same-origin: nothing to set
  bridgeInput.hidden = sourceKind !== 'bridge' || isLocalHost;
  connectBtn.textContent = current ? 'Disconnect' : 'Connect';
}

async function connect(): Promise<void> {
  await disconnect();
  integrator.reset();
  singlesChart.clear();
  coincChart.clear();
  const src: Source =
    sourceKind === 'webserial'
      ? new WebSerialSource()
      : sourceKind === 'sim'
        ? new SimulatorSource()
        : new BridgeSource(bridgeUrl);
  current = src;
  syncSourceUi();
  setStatus('warn', 'Connecting…');
  await src.start({
    packet: onPacket,
    status: onStatus,
    fail: (msg) => {
      setStatus('err', msg);
      // a failed Web Serial open leaves nothing running
      if (sourceKind === 'webserial' && current === src) {
        current = null;
        syncSourceUi();
      }
    },
  });
}

async function disconnect(): Promise<void> {
  const src = current;
  current = null;
  await src?.stop();
  syncSourceUi();
  setStatus('warn', 'Not connected');
}

sourceSelect.addEventListener('change', () => {
  sourceKind = sourceSelect.value as typeof sourceKind;
  savePref('source', sourceKind);
  void disconnect();
});
bridgeInput.addEventListener('change', () => {
  bridgeUrl = bridgeInput.value.trim();
  savePref('bridgeUrl', bridgeUrl);
  if (current && sourceKind === 'bridge') void connect();
});
connectBtn.addEventListener('click', () => {
  void (current ? disconnect() : connect());
});

syncSourceUi();
// Web Serial needs a click to open the port picker; the others can start now.
if (sourceKind !== 'webserial') void connect();
else setStatus('warn', 'Click Connect and choose the USB-serial adapter');
