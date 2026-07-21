/* WorldPop population-density dashboard.
 *
 * Loads a pre-aggregated 0.1-deg grid (docs/data/{meta.json,density.bin}) produced
 * by preprocess.py, then renders the sum of the user-selected gender x age layers
 * as a log-scaled heatmap over a dark basemap. Filtering is done client-side by
 * summing the selected layers per cell and repainting an offscreen canvas that a
 * deck.gl BitmapLayer draws onto the map — so multiselect is instant and zoom/pan
 * are handled natively by the map controller.
 */
'use strict';

const DATA_META = 'data/meta.json';
const DATA_BIN = 'data/density.bin';

// --- plasma color ramp (perceptually uniform, reads well on a dark basemap) ---
const RAMP = [
  [13, 8, 135], [84, 2, 163], [139, 10, 165], [185, 50, 137],
  [219, 92, 104], [244, 136, 73], [254, 188, 43], [240, 249, 33],
];
// 256-entry lookup table, precomputed once.
const LUT = (() => {
  const lut = new Uint8Array(256 * 3);
  const segs = RAMP.length - 1;
  for (let i = 0; i < 256; i++) {
    const t = i / 255 * segs;
    const k = Math.min(segs - 1, Math.floor(t));
    const f = t - k;
    const a = RAMP[k], b = RAMP[k + 1];
    lut[i * 3] = a[0] + (b[0] - a[0]) * f;
    lut[i * 3 + 1] = a[1] + (b[1] - a[1]) * f;
    lut[i * 3 + 2] = a[2] + (b[2] - a[2]) * f;
  }
  return lut;
})();

const fmt = new Intl.NumberFormat('en-US');
function fmtCompact(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(0) + 'k';
  return String(Math.round(n));
}

const state = {
  meta: null,
  N: 0,
  cols: 0,
  rows: 0,
  bounds: null,
  lonIdx: null,      // Uint16Array[N]
  latIdx: null,      // Uint16Array[N]
  layerData: {},     // layerKey -> Uint32Array[N]
  sumGrid: null,     // Uint32Array[cols*rows] current selection sum (for hover)
  canvas: null,      // offscreen paint target
  ctx: null,
  overlay: null,
  map: null,
  scaleMax: 1,
};

function selectedLayers() {
  const sexes = [...document.querySelectorAll('input.sex:checked')].map(e => e.value);
  const ages = [...document.querySelectorAll('input.age:checked')].map(e => e.value);
  const layers = [];
  for (const s of sexes) for (const a of ages) layers.push(`${s}_${a}`);
  return layers;
}

// 99.5th percentile of the nonzero sums -> top of the log color scale, so the
// ramp always spans the visible range regardless of which layers are selected.
function computeScaleMax(sums) {
  const nz = [];
  for (let i = 0; i < sums.length; i++) if (sums[i] > 0) nz.push(sums[i]);
  if (!nz.length) return 1;
  nz.sort((a, b) => a - b);
  const idx = Math.min(nz.length - 1, Math.floor(nz.length * 0.995));
  return Math.max(10, nz[idx]);
}

function repaint() {
  const layers = selectedLayers();
  const { N, cols, rows, lonIdx, latIdx, layerData } = state;

  const emptyHint = document.getElementById('empty-hint');
  emptyHint.hidden = layers.length !== 0;

  // Per-cell sum over the selected layers.
  const sums = new Uint32Array(N);
  let total = 0;
  for (const key of layers) {
    const arr = layerData[key];
    for (let i = 0; i < N; i++) sums[i] += arr[i];
  }
  for (let i = 0; i < N; i++) total += sums[i];
  document.getElementById('total').textContent =
    total > 0 ? fmt.format(total) : '0';

  const scaleMax = computeScaleMax(sums);
  state.scaleMax = scaleMax;
  const logMax = Math.log(scaleMax + 1);

  // Paint the offscreen canvas (row 0 = north). Cleared implicitly: a fresh
  // ImageData is zero-filled (fully transparent).
  const img = state.ctx.createImageData(cols, rows);
  const px = img.data;
  const sumGrid = new Uint32Array(cols * rows);

  for (let i = 0; i < N; i++) {
    const v = sums[i];
    if (v <= 0) continue;
    const cell = latIdx[i] * cols + lonIdx[i];
    sumGrid[cell] = v;
    let t = Math.log(v + 1) / logMax;
    if (t > 1) t = 1;
    const li = (t * 255) | 0;
    const p = cell * 4;
    px[p] = LUT[li * 3];
    px[p + 1] = LUT[li * 3 + 1];
    px[p + 2] = LUT[li * 3 + 2];
    px[p + 3] = 70 + (t * 175 | 0); // faint at low density, opaque at high
  }
  state.ctx.putImageData(img, 0, 0);
  state.sumGrid = sumGrid;

  updateLegend(scaleMax);
  renderBitmap();
}

function renderBitmap() {
  const b = state.bounds;
  // A fresh canvas snapshot forces deck.gl to re-upload the texture.
  const snapshot = document.createElement('canvas');
  snapshot.width = state.cols;
  snapshot.height = state.rows;
  snapshot.getContext('2d').drawImage(state.canvas, 0, 0);

  const layer = new deck.BitmapLayer({
    id: 'density',
    image: snapshot,
    bounds: [b.west, b.south, b.east, b.north],
    // The texture is equirectangular (rows evenly spaced in latitude). Tell deck.gl
    // to interpret it in lng/lat space so it resamples correctly onto the Mercator
    // basemap instead of stretching it linearly (which drifts toward the poles).
    _imageCoordinateSystem: deck.COORDINATE_SYSTEM.LNGLAT,
    pickable: true,
    opacity: 1,
    textureParameters: {
      minFilter: 'nearest',
      magFilter: 'nearest',
    },
  });
  state.overlay.setProps({ layers: [layer] });
}

function updateLegend(scaleMax) {
  // Gradient bar built from the same LUT.
  const stops = [];
  for (let i = 0; i <= 10; i++) {
    const c = i / 10 * 255 | 0;
    stops.push(`rgb(${LUT[c * 3]},${LUT[c * 3 + 1]},${LUT[c * 3 + 2]}) ${i * 10}%`);
  }
  document.getElementById('legend-bar').style.background =
    `linear-gradient(to right, ${stops.join(',')})`;

  // Log-spaced tick labels: 1 .. scaleMax at nice round values.
  const ticksEl = document.getElementById('legend-ticks');
  const logMax = Math.log(scaleMax + 1);
  const candidates = [1, 10, 100, 1000, 1e4, 1e5, 1e6];
  const chosen = candidates.filter(v => v <= scaleMax);
  if (chosen[chosen.length - 1] !== scaleMax) chosen.push(scaleMax);
  ticksEl.innerHTML = chosen
    .map(v => {
      const pos = (Math.log(v + 1) / logMax) * 100;
      return `<span style="position:absolute;left:${Math.min(96, pos)}%;transform:translateX(-50%)">${fmtCompact(v)}</span>`;
    })
    .join('');
  ticksEl.style.position = 'relative';
  ticksEl.style.height = '14px';
}

function getTooltip(info) {
  if (!info || !info.bitmap || !state.sumGrid) return null;
  const [x, y] = info.bitmap.pixel;
  if (x < 0 || y < 0 || x >= state.cols || y >= state.rows) return null;
  const v = state.sumGrid[y * state.cols + x];
  if (!v) return null;
  const lng = info.coordinate ? info.coordinate[0].toFixed(2) : '';
  const lat = info.coordinate ? info.coordinate[1].toFixed(2) : '';
  return {
    html: `<b>${fmt.format(v)}</b> people<br/><span style="color:#9aa0ad">${lat}, ${lng}</span>`,
  };
}

async function loadData() {
  const meta = await (await fetch(DATA_META)).json();
  state.meta = meta;
  state.cols = meta.cols;
  state.rows = meta.rows;
  state.bounds = meta.bounds;

  const buf = await (await fetch(DATA_BIN)).arrayBuffer();
  const dv = new DataView(buf);
  const N = dv.getUint32(0, true);
  state.N = N;

  let off = 4;
  state.lonIdx = new Uint16Array(buf, off, N); off += 2 * N;
  state.latIdx = new Uint16Array(buf, off, N); off += 2 * N;
  for (const key of meta.layers) {
    state.layerData[key] = new Uint32Array(buf, off, N);
    off += 4 * N;
  }

  state.canvas = document.createElement('canvas');
  state.canvas.width = state.cols;
  state.canvas.height = state.rows;
  state.ctx = state.canvas.getContext('2d', { willReadFrequently: true });
}

function initMap() {
  const style = {
    version: 8,
    sources: {
      carto: {
        type: 'raster',
        tiles: [
          'https://a.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png',
          'https://b.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png',
          'https://c.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png',
        ],
        tileSize: 256,
        attribution: '© OpenStreetMap contributors © CARTO',
      },
    },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': '#0b0b0f' } },
      { id: 'carto', type: 'raster', source: 'carto' },
    ],
  };

  const map = new maplibregl.Map({
    container: 'map',
    style,
    center: [10, 25],
    zoom: 1.4,
    minZoom: 0,
    maxZoom: 10,
    attributionControl: { compact: true },
  });
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');
  state.map = map;

  const overlay = new deck.MapboxOverlay({ interleaved: false, layers: [], getTooltip });
  map.addControl(overlay);
  state.overlay = overlay;
  return map;
}

function wireControls() {
  document.querySelectorAll('input.sex, input.age').forEach(el =>
    el.addEventListener('change', repaint));
  document.querySelectorAll('button.mini').forEach(btn =>
    btn.addEventListener('click', () => {
      const cls = btn.dataset.all; // "sex" | "age"
      const boxes = [...document.querySelectorAll(`input.${cls}`)];
      const allOn = boxes.every(b => b.checked);
      boxes.forEach(b => { b.checked = !allOn; });
      repaint();
    }));
}

async function main() {
  const map = initMap();
  wireControls();
  await loadData();
  document.getElementById('loading').hidden = true;
  // The deck.gl overlay renders independently of basemap tile loading, so paint
  // immediately rather than gating on the map's (possibly already-fired) load event.
  repaint();
}

main().catch(err => {
  console.error(err);
  const el = document.getElementById('loading');
  el.hidden = false;
  el.textContent = 'Failed to load data: ' + err.message;
});
