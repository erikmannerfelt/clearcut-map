// Clear-cut map of the test areas (Arvidsjaur, Tervola). Tiles store the share of trees voting "cut" as gray
// 0–250 (value / 250 = share of the 100 trees); they are colored and thresholded
// here so one tile set serves every threshold.

const THRESHOLD_STEPS = 20; // the bar moves in 5% steps of tree agreement
const BASEMAPS = {
  map: {
    url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    maxNativeZoom: 19,
    attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
  },
  satellite: {
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    maxNativeZoom: 18,
    attribution: "Imagery © Esri, Maxar, Earthstar Geographics, and the GIS User Community",
  },
};
const SPEEDS = [0.5, 1, 2, 4];
// matplotlib YlOrRd (ColorBrewer, 9 classes), as in the crevasse map.
const YLORRD = ["#ffffcc", "#ffeda0", "#fed976", "#feb24c", "#fd8d3c", "#fc4e2a", "#e31a1c", "#bd0026", "#800026"];
const COLORS = { detected: "#963b3b", official: "#333399", boundary: "#333333" };

const $ = (id) => document.getElementById(id);
const isWide = () => window.matchMedia("(min-width: 720px)").matches;
// The test area comes from the URL (#r=<key>); each has its own data, tiles and images.
const DEFAULT_REGION = "arvidsjaur";
const REGION = /^[a-z]+$/.test(new URLSearchParams(location.hash.slice(1)).get("r") ?? "")
  ? new URLSearchParams(location.hash.slice(1)).get("r") : DEFAULT_REGION;
const fetchJson = (url) => fetch(url).then((r) => {
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r.json();
});

// RGBA packed as little-endian uint32, so a pixel is written in one store.
// Values run 0–250; the color scale spans that range.
function buildLut() {
  const stops = YLORRD.map((hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)));
  const lut = new Uint32Array(256);
  for (let v = 0; v < 256; v++) {
    const pos = (Math.min(v, 250) / 250) * (stops.length - 1);
    const i = Math.min(Math.floor(pos), stops.length - 2);
    const f = pos - i;
    const [r, g, b] = [0, 1, 2].map((c) => Math.round(stops[i][c] + (stops[i + 1][c] - stops[i][c]) * f));
    lut[v] = ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0;
  }
  return lut;
}
const LUT = buildLut();

const state = {
  year: 2025,
  threshold: 10, // steps of 5%
  speed: 1,
  playing: false,
  basemap: "map",
  fellings: false,
  detections: false,
  boundary: true,
  opacity: 0.9,
  selection: null, // { kind: "detection" | "felling" | "municipality", index }
};
let meta = null;
let municipality = null;
let detections = null; // decoded records, see loadFeatures
let fellings = null;

// ---------- URL state ----------
function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  const num = (k) => (p.has(k) && Number.isFinite(+p.get(k)) ? +p.get(k) : null);
  return {
    year: num("y"), threshold: num("t"), view: p.get("v"), basemap: p.get("b"),
    fellings: p.get("f"), detections: p.get("d"), boundary: p.get("m"), selection: p.get("s"),
  };
}
let hashTimer = null;
function writeHash() {
  clearTimeout(hashTimer);
  hashTimer = setTimeout(() => {
    const c = map.getCenter();
    const p = new URLSearchParams({
      ...(REGION !== DEFAULT_REGION ? { r: REGION } : {}), y: state.year, t: state.threshold, v: `${map.getZoom()}/${c.lat.toFixed(4)}/${c.lng.toFixed(4)}`,
    });
    if (state.basemap !== "map") p.set("b", state.basemap);
    if (state.fellings) p.set("f", "1");
    if (state.detections) p.set("d", "1");
    if (!state.boundary) p.set("m", "0");
    const s = state.selection;
    if (s) p.set("s", s.kind === "municipality" ? "m" : `${s.kind[0]}${(s.kind === "detection" ? detections : fellings)[s.index].id}`);
    history.replaceState(null, "", `#${p.toString().replaceAll("%2F", "/")}`);
  }, 250);
}

// ---------- Map ----------
const map = L.map("map", { zoomControl: false, minZoom: 6, maxZoom: 16, zoomSnap: 0.5 });
L.control.zoom({ position: "bottomright" }).addTo(map);
map.attributionControl.setPrefix(false);
const basemapLayers = Object.fromEntries(Object.entries(BASEMAPS).map(([key, b]) => [
  key, L.tileLayer(b.url, { maxZoom: 16, maxNativeZoom: b.maxNativeZoom, attribution: b.attribution }),
]));
map.createPane("cuts").style.zIndex = 350;
map.createPane("outlines").style.zIndex = 430;
const outlineRenderer = L.canvas({ pane: "outlines", padding: 0.2 });

function setBasemap(key) {
  if (!BASEMAPS[key]) key = "map";
  state.basemap = key;
  for (const [k, layer] of Object.entries(basemapLayers)) {
    if (k === key) layer.addTo(map);
    else layer.remove();
  }
  document.querySelector(`input[name="basemap"][value="${key}"]`).checked = true;
  writeHash();
}

// ---------- Probability value tiles ----------
let tileIndex = null;
let thresholdVersion = 0;
// One shared canvas decodes every tile PNG to raw values.
const scratch = document.createElement("canvas");
scratch.width = scratch.height = 256;
const scratchCtx = scratch.getContext("2d", { willReadFrequently: true });

function recolor(canvas) {
  const raw = canvas._raw;
  if (!raw) return;
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(256, 256);
  const out = new Uint32Array(img.data.buffer);
  // Coarse zooms hold 2×2 means, so the cut sits half a step below the chosen level.
  const cut = state.threshold === 0 ? 1 : ((state.threshold - 0.5) / THRESHOLD_STEPS) * meta.probabilityScale;
  for (let i = 0, j = 0; j < out.length; i += 4, j++) {
    const v = raw[i];
    if (v !== 0 && v >= cut) out[j] = LUT[v];
  }
  ctx.putImageData(img, 0, 0);
  canvas._version = thresholdVersion;
}

const CutLayer = L.GridLayer.extend({
  createTile(coords, done) {
    const canvas = L.DomUtil.create("canvas");
    canvas.width = canvas.height = 256;
    if (!tileIndex?.[this.options.year]?.[coords.z]?.has(`${coords.x},${coords.y}`)) {
      queueMicrotask(() => done(null, canvas));
      return canvas;
    }
    // Hatched until the data arrive, so loading never reads as "no cuts".
    canvas.classList.add("pending");
    const img = new Image();
    img.onload = () => {
      scratchCtx.clearRect(0, 0, 256, 256);
      scratchCtx.drawImage(img, 0, 0);
      canvas._raw = scratchCtx.getImageData(0, 0, 256, 256).data;
      recolor(canvas);
      canvas.classList.remove("pending");
      done(null, canvas);
    };
    img.onerror = () => { canvas.classList.remove("pending"); done(null, canvas); };
    img.src = `tiles/${REGION}/${this.options.year}/${coords.z}/${coords.x}/${coords.y}.png`;
    return canvas;
  },
  refresh() {
    for (const { el } of Object.values(this._tiles)) if (el._version !== thresholdVersion) recolor(el);
  },
});

const cutLayers = new Map();
function cutLayer(year) {
  if (!cutLayers.has(year)) {
    const layer = new CutLayer({
      year, pane: "cuts", className: "cut-layer",
      minNativeZoom: meta.minNativeZoom, maxNativeZoom: meta.maxNativeZoom,
      bounds: L.latLngBounds(meta.bounds).pad(0.05), keepBuffer: 1, opacity: 0, updateWhenZooming: false,
    });
    layer.on("loading load", updateLoading);
    cutLayers.set(year, layer);
  }
  return cutLayers.get(year);
}
const nextYear = (year) => meta.years[(meta.years.indexOf(year) + 1) % meta.years.length];

// Only the shown year, plus the next one while playing, stay on the map: every
// attached layer fetches and decodes tiles on each pan.
function syncLayers() {
  const keep = new Set([state.year]);
  if (state.playing) keep.add(nextYear(state.year));
  for (const [year, layer] of cutLayers) if (!keep.has(year) && map.hasLayer(layer)) layer.remove();
  for (const year of keep) {
    const layer = cutLayer(year);
    if (!map.hasLayer(layer)) layer.addTo(map);
    const shown = year === state.year;
    layer.setOpacity(shown ? state.opacity : 0);
    layer.setZIndex(shown ? 2 : 1);
  }
  updateLoading();
}

function updateLoading() {
  const layer = cutLayers.get(state.year);
  $("controls").classList.toggle("loading", Boolean(layer && map.hasLayer(layer) && layer.isLoading()));
}

function showYear(year) {
  state.year = year;
  // A selected cut or felling belongs to one year.
  const s = state.selection;
  if (s && s.kind !== "municipality" && (s.kind === "detection" ? detections : fellings)[s.index].year !== year) select(null);
  syncLayers();
  cutLayer(year).refresh();
  $("year").value = year;
  $("year-label").textContent = year;
  for (const span of $("year-ticks").children) span.classList.toggle("on", +span.dataset.year === year);
  drawOverlays();
  if (state.selection?.kind === "municipality") drawChart();
  writeHash();
}

// The tiles hold no values below meta.displayFloor, so the bar cannot go lower.
const floorSteps = () => Math.round((meta?.displayFloor ?? 0) * THRESHOLD_STEPS);
function setThreshold(steps) {
  steps = Math.max(steps, floorSteps());
  state.threshold = steps;
  thresholdVersion++;
  cutLayer(state.year).refresh();
  const pct = Math.round((steps / THRESHOLD_STEPS) * 100);
  $("threshold-label").textContent = steps === 0 ? "all" : `≥ ${pct}%`;
  $("bar-dim").style.width = `calc((100% - 14px) * ${steps / THRESHOLD_STEPS})`;
  $("threshold").value = steps;
  writeHash();
}

// ---------- Vector features: detections, official fellings, municipality ----------
// Each file holds records of named fields whose last field is a list of rings of
// delta-encoded integer Web Mercator coordinates in units of `quantum` metres.
function decodeRings(encoded, quantum) {
  const bbox = [Infinity, Infinity, -Infinity, -Infinity];
  const rings = encoded.map((flat) => {
    const ring = new Float64Array(flat.length);
    let x = 0, y = 0;
    for (let k = 0; k < flat.length; k += 2) {
      x += flat[k]; y += flat[k + 1];
      ring[k] = x * quantum; ring[k + 1] = y * quantum;
      if (ring[k] < bbox[0]) bbox[0] = ring[k];
      if (ring[k + 1] < bbox[1]) bbox[1] = ring[k + 1];
      if (ring[k] > bbox[2]) bbox[2] = ring[k];
      if (ring[k + 1] > bbox[3]) bbox[3] = ring[k + 1];
    }
    return ring;
  });
  return { rings, bbox };
}

function decodeFeatures({ quantum, fields, records }) {
  return records.map((record) => {
    const f = Object.fromEntries(fields.slice(0, -1).map((name, i) => [name, record[i]]));
    Object.assign(f, decodeRings(record.at(-1), quantum));
    return f;
  });
}

let featuresPromise = null;
function loadFeatures() {
  featuresPromise ??= Promise.all([fetchJson(`data/${REGION}/detections.json`), fetchJson(`data/${REGION}/fellings.json`)])
    .then(([d, f]) => {
      detections = decodeFeatures(d);
      fellings = decodeFeatures(f);
      drawOverlays();
    });
  return featuresPromise;
}

function latLngs(feature) {
  return feature.rings.map((ring) => {
    const out = [];
    for (let k = 0; k < ring.length; k += 2) {
      out.push(L.Projection.SphericalMercator.unproject(L.point(ring[k], ring[k + 1])));
    }
    return out;
  });
}

// Even-odd ray casting over all rings, so holes are excluded.
function contains(feature, p) {
  const [x0, y0, x1, y1] = feature.bbox;
  if (p.x < x0 || p.x > x1 || p.y < y0 || p.y > y1) return false;
  let inside = false;
  for (const r of feature.rings) {
    for (let a = 0, b = r.length - 2; a < r.length; b = a, a += 2) {
      const crosses = (r[a + 1] > p.y) !== (r[b + 1] > p.y);
      if (crosses && p.x < ((r[b] - r[a]) * (p.y - r[a + 1])) / (r[b + 1] - r[a + 1]) + r[a]) inside = !inside;
    }
  }
  return inside;
}

// The smallest feature of the shown year under the point; detections win over fellings.
function featureAt(latlng) {
  const p = L.Projection.SphericalMercator.project(latlng);
  for (const [kind, list] of [["detection", detections], ["felling", fellings]]) {
    let best = null;
    list.forEach((f, index) => {
      if (f.year !== state.year || !contains(f, p)) return;
      if (best === null || f.areaHa < list[best].areaHa) best = index;
    });
    if (best !== null) return { kind, index: best };
  }
  return null;
}

const STYLES = {
  detection: { color: COLORS.detected, weight: 1.4, opacity: 0.95, fill: false, interactive: false },
  felling: { color: COLORS.official, weight: 1.4, opacity: 0.95, fill: false, dashArray: "4 3", interactive: false },
  boundary: { color: COLORS.boundary, weight: 1.8, opacity: 0.8, fill: false, dashArray: "8 5", interactive: false },
  pilot: { color: COLORS.boundary, weight: 2, opacity: 0.9, fill: false, interactive: false },
  selected: { weight: 3, opacity: 1, fillOpacity: 0.08, fill: true, dashArray: null },
};
let overlayLayers = { detection: null, felling: null };
let boundaryLayer = null;
let selectedLayer = null;

// Outlines of the shown year only, so the map compares like with like.
function drawOverlays() {
  for (const kind of ["detection", "felling"]) {
    overlayLayers[kind]?.remove();
    overlayLayers[kind] = null;
    const on = kind === "detection" ? state.detections : state.fellings;
    const list = kind === "detection" ? detections : fellings;
    if (!on || !list) continue;
    overlayLayers[kind] = L.layerGroup(
      list.filter((f) => f.year === state.year).map((f) => L.polygon(latLngs(f), { ...STYLES[kind], renderer: outlineRenderer })),
    ).addTo(map);
  }
  selectedLayer?.bringToFront();
}

async function setOverlay(kind, on) {
  if (kind === "detection") state.detections = on;
  else state.fellings = on;
  $(kind === "detection" ? "detections-toggle" : "fellings-toggle").checked = on;
  writeHash();
  if (on) await loadFeatures();
  drawOverlays();
}

// The test area (municipality, around Arvidsjaur plus 20 km): the world outside it is greyed out and its
// edge drawn, since no data exist beyond it.
function drawPilotArea() {
  const pilot = latLngs(decodeRings(municipality.pilotRings, municipality.quantum));
  const world = [[-89, -179], [-89, 179], [89, 179], [89, -179]];
  L.polygon([world, ...pilot], {
    stroke: false, fillColor: "#5a5a5a", fillOpacity: 0.35, interactive: false, renderer: outlineRenderer,
  }).addTo(map);
  L.polygon(pilot, { ...STYLES.pilot, renderer: outlineRenderer }).addTo(map);
}

function setBoundary(on) {
  state.boundary = on;
  $("boundary-toggle").checked = on;
  boundaryLayer ??= L.polygon(latLngs(decodeRings(municipality.rings, municipality.quantum)), {
    ...STYLES.boundary, renderer: outlineRenderer,
  });
  if (on) boundaryLayer.addTo(map);
  else boundaryLayer.remove();
  writeHash();
}

// ---------- Panel ----------
const fmtHa = (v) => `${v < 10 ? v.toFixed(1) : Math.round(v).toLocaleString("en")} ha`;
const fmtPct = (v) => `${Math.round(v * 100)}%`;

function setFacts(rows) {
  $("p-facts").replaceChildren(...rows.flatMap(([k, v]) => {
    const dt = document.createElement("dt");
    dt.textContent = k;
    const dd = document.createElement("dd");
    dd.textContent = v;
    return [dt, dd];
  }));
}

function setActions(actions) {
  $("p-actions").replaceChildren(...actions.map(([label, handler]) => {
    const b = document.createElement("button");
    b.className = "action";
    b.textContent = label;
    b.addEventListener("click", handler);
    return b;
  }));
}

function select(selection, { zoom = false } = {}) {
  state.selection = selection;
  selectedLayer?.remove();
  selectedLayer = null;
  if (selection === null) {
    $("panel").hidden = true;
    writeHash();
    return;
  }
  retireHint();
  $("chart").replaceChildren();
  showChip(null);
  setActions([]);
  if (selection.kind === "municipality") {
    showMunicipality();
  } else {
    const isDetection = selection.kind === "detection";
    const f = (isDetection ? detections : fellings)[selection.index];
    if (f.year !== state.year) showYear(f.year);
    (isDetection ? showDetection : showFelling)(f);
    selectedLayer = L.polygon(latLngs(f), {
      ...STYLES[selection.kind], ...STYLES.selected, fillColor: STYLES[selection.kind].color, renderer: outlineRenderer,
    }).addTo(map);
  }
  $("panel").style.transform = "";
  $("panel").hidden = false;
  if (selectedLayer && zoom) {
    const opts = { maxZoom: 15, ...panelPadding() };
    if (zoom === "instant") map.fitBounds(selectedLayer.getBounds(), opts);
    else map.flyToBounds(selectedLayer.getBounds(), { ...opts, duration: 0.6 });
  }
  writeHash();
}

// Norway has no official felling records; its comparison layer is a satellite clear-cut map.
const isReference = () => meta.labels === "miljodirektoratet";
const recordWord = () => (isReference() ? "Reference cut" : "Official felling");

function showDetection(d) {
  $("p-title").textContent = `Detected cut, ${d.year}`;
  $("p-sub").textContent = `Detection ${d.id}`;
  let official = "Not recorded";
  if (d.officialFraction >= meta.matchFraction) official = `Yes (${fmtPct(d.officialFraction)} of area)`;
  else if (d.officialFraction > 0) official = `Partly (${fmtPct(d.officialFraction)})`;
  setFacts([
    ["Area", fmtHa(d.areaHa)],
    ["Probability", fmtPct(d.probability)],
    [isReference() ? "In reference" : "Official", official],
  ]);
  showChip(`d${d.id}`, COLORS.detected);
  const match = fellings.findIndex((f) => f.id === d.officialId);
  if (match >= 0) setActions([[`Show ${recordWord().toLowerCase()}`, () => select({ kind: "felling", index: match })]]);
}

// Metsäkeskus records give a completion date; for data source 202 it precedes the cut.
const YEAR_BASIS = {
  "embedding change": (f) => `${f.year} (most change within 2 years of the recorded date)`,
  recorded: (f) => `${f.year} (recorded; may be cut up to 2 years later)`,
};

function showFelling(f) {
  $("p-title").textContent = `${recordWord()}, ${f.year}`;
  let detected = "No";
  if (f.detectedFraction >= meta.matchFraction) detected = `Yes (${fmtPct(f.detectedFraction)} of area)`;
  else if (f.detectedFraction > 0) detected = `Partly (${fmtPct(f.detectedFraction)})`;
  if (isReference()) {
    $("p-sub").textContent = "Miljødirektoratet satellite clear-cut layer (Landsat)";
    setFacts([
      ["Area", fmtHa(f.areaHa)],
      ["Year in layer", String(f.year)],
      ["Detected", detected],
    ]);
  } else if (meta.labels === "metsakeskus") {
    $("p-sub").textContent = `Metsäkeskus, completed operation ${f.id}`;
    setFacts([
      ["Area", fmtHa(f.areaHa)],
      ["Completed", f.preDate],
      ...(YEAR_BASIS[f.basis] ? [["Shown in", YEAR_BASIS[f.basis](f)]] : []),
      ["Type", f.type],
      ["Detected", detected],
    ]);
  } else {
    $("p-sub").textContent = `Skogsstyrelsen, utförd avverkning ${f.id}`;
    setFacts([
    ["Area", fmtHa(f.areaHa)],
    ["Felled", f.preDate ? `${f.preDate} – ${f.postDate}` : `before ${f.postDate}`],
    ...(f.year !== f.postYear
      ? [["Shown in", `${f.year} (after-image from ${municipality.lateSeasonCutoff} or later)`]]
      : []),
    ["Type", f.type],
    ["Mapped by", f.source === "Bildanalys" ? "automatic" : f.source === "Förändringsanalys" ? "change analysis" : f.source || "unknown"],
    ["Detected", detected],
    ]);
  }
  // A detected felling's images are those of its matching detection.
  if (f.detectedFraction >= meta.matchFraction && f.detectionId >= 0) showChip(`d${f.detectionId}`, COLORS.detected);
  else showChip(`f${f.id}`, COLORS.official);
  const match = detections.findIndex((d) => d.id === f.detectionId);
  if (match >= 0) setActions([["Show detection", () => select({ kind: "detection", index: match })]]);
}

function showMunicipality() {
  const m = municipality;
  const total = (k) => m[k].reduce((a, b) => a + b, 0);
  $("p-title").textContent = `${m.name} municipality`;
  // Where the official records cover only part of the municipality, both totals are for that part.
  const partial = m.coveredKm2 < m.areaKm2 * 0.98;
  $("p-sub").textContent = partial
    ? `${m.coveredKm2.toLocaleString("en")} of ${m.areaKm2.toLocaleString("en")} km² (private forest), ${m.years[0]}–${m.years.at(-1)}`
    : `${m.areaKm2.toLocaleString("en")} km², ${m.years[0]}–${m.years.at(-1)}`;
  setFacts([
    ["Detected cuts", `${fmtHa(total("detected_ha"))} (${fmtPct(total("detected_matched_ha") / total("detected_ha"))} matched)`],
    [isReference() ? "Reference cuts" : "Official fellings", `${fmtHa(total("official_ha"))} (${fmtPct(total("official_matched_ha") / total("official_ha"))} detected)`],
  ]);
  drawChart();
}

// Sentinel-2 before/after pair, fading back and forth; click pauses. Each pair has a
// small JSON (dates, chip size, outline in chip pixels) fetched when its panel opens.
// Detected fellings have no pair of their own and show their detection's pair.
let chipKey = null;
// The image square is shown (empty) at once, so the panel has its final size before
// the map zooms to clear it.
async function showChip(key, color) {
  chipKey = key;
  const figure = $("p-chip");
  figure.hidden = !key;
  figure.classList.remove("missing", "paused");
  $("chip-missing").hidden = true;
  $("chip-before").removeAttribute("src");
  $("chip-after").removeAttribute("src");
  $("chip-outline").replaceChildren();
  $("chip-dates").textContent = "";
  if (!key) return;
  let chip;
  try {
    chip = await fetchJson(`chips/${REGION}/${key}.json`);
  } catch {
    if (chipKey === key) { figure.classList.add("missing"); $("chip-missing").hidden = false; }
    return;
  }
  if (chipKey !== key) return; // another feature was selected meanwhile
  const [before, after, size, rings] = chip;
  $("chip-before").src = `chips/${REGION}/${key}_before.webp`;
  $("chip-after").src = `chips/${REGION}/${key}_after.webp`;
  $("chip-dates").textContent = `${before} → ${after}`;
  const ns = "http://www.w3.org/2000/svg";
  const svg = $("chip-outline");
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  svg.replaceChildren(...rings.map((flat) => {
    const path = document.createElementNS(ns, "polygon");
    const points = [];
    for (let k = 0; k < flat.length; k += 2) points.push(`${flat[k]},${flat[k + 1]}`);
    path.setAttribute("points", points.join(" "));
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", color);
    path.setAttribute("stroke-width", Math.max(size / 160, 0.6));
    path.setAttribute("stroke-opacity", 0.9);
    return path;
  }));
}

// Keep a fitted feature clear of the side card (wide screens) or bottom sheet (phones).
function panelPadding() {
  const panel = $("panel").getBoundingClientRect();
  return isWide()
    ? { paddingTopLeft: [panel.right + 20, 20], paddingBottomRight: [20, 140] }
    : { paddingTopLeft: [20, 70], paddingBottomRight: [20, window.innerHeight - panel.top + 20] };
}

// Yearly area inside the municipality: detected (red) against official (blue).
function drawChart() {
  const m = municipality;
  const W = 320, H = 180, pad = { l: 46, r: 16, t: 22, b: 20 };
  const years = m.years;
  const ymax = Math.max(...m.detected_ha, ...m.official_ha, 1) * 1.08;
  const x = (i) => pad.l + (i / (years.length - 1)) * (W - pad.l - pad.r);
  const y = (v) => H - pad.b - (v / ymax) * (H - pad.t - pad.b);
  const ns = "http://www.w3.org/2000/svg";
  const el = (tag, attrs, text) => {
    const n = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": "Clear-cut area by year" });
  for (const t of niceTicks(ymax)) {
    svg.append(el("line", { x1: pad.l, x2: W - pad.r, y1: y(t), y2: y(t), stroke: "#dddddd", "stroke-width": 0.5 }));
    svg.append(el("text", { x: pad.l - 4, y: y(t) + 3, "text-anchor": "end", fill: "#333" }, formatTick(t)));
  }
  const yMid = (pad.t + H - pad.b) / 2;
  svg.append(el("text", {
    x: 10, y: yMid, transform: `rotate(-90 10 ${yMid})`, "text-anchor": "middle", fill: "#6b6b6b",
  }, "Clear-cut area (ha)"));
  const iCur = years.indexOf(state.year);
  if (iCur >= 0) {
    svg.append(el("line", {
      x1: x(iCur), x2: x(iCur), y1: pad.t, y2: H - pad.b, stroke: "#6b6b6b", "stroke-width": 1, "stroke-dasharray": "3 2",
    }));
  }
  const series = [["detected_ha", COLORS.detected, "Detected"], ["official_ha", COLORS.official, isReference() ? "Reference" : "Official"]];
  series.forEach(([key, color, label], s) => {
    svg.append(el("polyline", {
      points: m[key].map((v, i) => `${x(i)},${y(v)}`).join(" "), fill: "none", stroke: color, "stroke-width": 1.5,
    }));
    m[key].forEach((v, i) => svg.append(el("circle", { cx: x(i), cy: y(v), r: i === iCur ? 4 : 2.5, fill: color })));
    const lx = pad.l + 6 + s * 90;
    svg.append(el("line", { x1: lx, x2: lx + 14, y1: 9, y2: 9, stroke: color, "stroke-width": 2 }));
    svg.append(el("text", { x: lx + 18, y: 12, fill: "#333" }, label));
  });
  const slot = (W - pad.l - pad.r) / (years.length - 1);
  years.forEach((yr, i) => {
    if (i % 2 === 0) svg.append(el("text", { x: x(i), y: H - 6, "text-anchor": "middle", fill: "#333" }, yr));
    // Tap a year in the chart to jump the map there.
    const hit = el("rect", {
      class: "pt", x: x(i) - slot / 2, y: pad.t, width: slot, height: H - pad.t - pad.b, fill: "transparent",
    });
    hit.append(el("title", {}, `${yr}: detected ${fmtHa(m.detected_ha[i])}, official ${fmtHa(m.official_ha[i])}`));
    hit.addEventListener("click", () => { stop(); showYear(yr); });
    svg.append(hit);
  });
  const note = document.createElement("p");
  note.className = "muted small chart-note";
  // Finnish reports can precede the cut by up to two years, so the last years' official totals run high.
  if (meta.labels === "metsakeskus") note.textContent = "Official totals count reported cuts in their recorded year; some are cut up to two years later, so recent years run high.";
  if (isReference()) note.textContent = "Norway has no official felling records. The reference is Miljødirektoratet's Landsat clear-cut layer, itself a model: it includes storm, fire and insect damage, many of its cuts show no visible change, and it ends in 2024.";
  $("chart").replaceChildren(svg, ...(note.textContent ? [note] : []));
}

function niceTicks(max) {
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((s) => s * mag).find((s) => s >= raw);
  const out = [];
  for (let t = 0; t <= max + 1e-9; t += step) out.push(+t.toPrecision(6));
  return out;
}
const formatTick = (t) => (t === 0 ? "0" : t >= 10 ? t.toLocaleString("en", { maximumFractionDigits: 0 }) : String(+t.toPrecision(2)));

// Drag the bottom sheet down to dismiss it (phones only; it is a side card otherwise).
function enableSheetDrag(panel) {
  let startY = null, startT = 0, dy = 0;
  panel.addEventListener("touchstart", (e) => {
    if (isWide() || panel.scrollTop > 0) return;
    startY = e.touches[0].clientY;
    startT = e.timeStamp;
    dy = 0;
    panel.style.transition = "none";
  }, { passive: true });
  panel.addEventListener("touchmove", (e) => {
    if (startY === null) return;
    dy = e.touches[0].clientY - startY;
    if (dy <= 0) { panel.style.transform = ""; return; } // upward: let the sheet scroll
    e.preventDefault();
    panel.style.transform = `translateY(${dy}px)`;
  }, { passive: false });
  panel.addEventListener("touchend", (e) => {
    if (startY === null) return;
    startY = null;
    const velocity = dy / Math.max(e.timeStamp - startT, 1);
    panel.style.transition = "transform 0.18s ease-out";
    if (dy > 90 || (dy > 30 && velocity > 0.5)) {
      panel.style.transform = "translateY(110%)";
      setTimeout(() => {
        select(null);
        panel.style.transition = "";
        panel.style.transform = "";
      }, 180);
    } else {
      panel.style.transform = "";
    }
  });
}

// ---------- Playback ----------
let timer = null;
function step(delta = 1) {
  const ys = meta.years;
  showYear(ys[(ys.indexOf(state.year) + delta + ys.length) % ys.length]);
}
function tick() {
  // Hold the frame until both the shown and the upcoming year have their tiles.
  const current = cutLayers.get(state.year);
  const upcoming = cutLayers.get(nextYear(state.year));
  if (current?.isLoading() || upcoming?.isLoading()) return;
  step(1);
}
function play() {
  // A selected cut or felling belongs to one year; playing moves on from it.
  if (state.selection && state.selection.kind !== "municipality") select(null);
  state.playing = true;
  $("play").classList.add("playing");
  $("play").setAttribute("aria-label", "Pause");
  syncLayers();
  clearInterval(timer);
  timer = setInterval(tick, 1000 / state.speed);
}
function stop() {
  if (!state.playing) return;
  state.playing = false;
  $("play").classList.remove("playing");
  $("play").setAttribute("aria-label", "Play");
  clearInterval(timer);
  syncLayers();
}

// ---------- Init ----------
async function init() {
  const [m, mun, idx, regions] = await Promise.all([
    fetchJson(`data/${REGION}/meta.json`), fetchJson(`data/${REGION}/municipality.json`),
    fetchJson(`data/${REGION}/tiles.json`), fetchJson("data/regions.json"),
  ]);
  $("region").replaceChildren(...regions.map((r) => new Option(r.name, r.key, false, r.key === REGION)));
  document.title = `${mun.name} – Clear-cut Map`;
  meta = m;
  municipality = mun;
  if (isReference()) $("fellings-toggle").nextElementSibling.lastChild.textContent = "Reference cuts (Landsat)";
  // Per year and zoom, the tiles that exist (others are empty and never requested).
  tileIndex = Object.fromEntries(Object.entries(idx).map(([year, zooms]) => [
    year, Object.fromEntries(Object.entries(zooms).map(([z, xy]) => [z, new Set(xy.map(([x, y]) => `${x},${y}`))])),
  ]));

  const h = readHash();
  $("year").min = meta.years[0];
  $("year").max = meta.years.at(-1);
  $("year-ticks").replaceChildren(...meta.years.map((yr) => {
    const s = document.createElement("span");
    s.dataset.year = yr;
    s.textContent = `’${String(yr).slice(2)}`;
    return s;
  }));

  // Keep the view on the pilot area: no zooming out beyond it, little panning past it.
  const pilotBounds = L.latLngBounds(meta.bounds);
  map.setMaxBounds(pilotBounds.pad(0.15));
  map.options.maxBoundsViscosity = 0.8;
  map.setMinZoom(Math.floor(map.getBoundsZoom(pilotBounds.pad(0.05)) * 2) / 2);
  if (h.view) {
    const [z, lat, lng] = h.view.split("/").map(Number);
    map.setView([lat, lng], z);
  } else {
    map.fitBounds(pilotBounds);
  }
  drawPilotArea();
  setBasemap(h.basemap ?? "map");
  setBoundary(h.boundary !== "0");
  showYear(meta.years.includes(h.year) ? h.year : meta.years.at(-1));
  const t = h.threshold;
  setThreshold(t !== null && t >= 0 && t <= THRESHOLD_STEPS ? Math.round(t) : state.threshold);
  if (h.fellings === "1") setOverlay("felling", true);
  if (h.detections === "1") setOverlay("detection", true);
  if (h.selection === "m") {
    select({ kind: "municipality" });
  } else if (h.selection) {
    await loadFeatures();
    const kind = h.selection[0] === "d" ? "detection" : "felling";
    const index = (kind === "detection" ? detections : fellings).findIndex((f) => String(f.id) === h.selection.slice(1));
    if (index >= 0) select({ kind, index }, { zoom: h.view ? false : "instant" });
  }

  // The disclaimer greets first visits only; it stays one click away under ⓘ.
  if (!remembered("noticeSeen")) {
    $("notice").hidden = false;
    remember("noticeSeen");
  }
  map.on("moveend", writeHash);
  map.on("zoomend", maybeShowHint);
  maybeShowHint();
  // Fetch the vector features once the first view has settled, so the first tap answers at once.
  setTimeout(loadFeatures, 2500);
}

// ---------- First-visit guidance ----------
// The hint retires for good once seen or used. Without storage (private windows)
// it simply shows again next visit.
function remembered(key) {
  try { return localStorage.getItem(key) === "1"; } catch { return false; }
}
function remember(key) {
  try { localStorage.setItem(key, "1"); } catch { /* storage unavailable */ }
}
const finePointer = window.matchMedia("(hover: hover) and (pointer: fine)");
// Below this zoom most cuts are a few pixels wide, so the hint would invite missed taps.
const HINT_MIN_ZOOM = 11;
function maybeShowHint() {
  if (!$("hint").hidden || remembered("cutHintDone") || state.selection !== null) return;
  if (map.getZoom() < HINT_MIN_ZOOM) return;
  $("hint-text").textContent = `${finePointer.matches ? "Click" : "Tap"} a cut for details`;
  $("hint").hidden = false;
}
function retireHint() {
  $("hint").hidden = true;
  remember("cutHintDone");
}

// Pointer cursor over a clickable feature (mouse only).
let hoverLatLng = null;
let hoverFrame = 0;
map.on("mousemove", (e) => {
  if (!finePointer.matches || !detections || e.originalEvent.buttons) return;
  hoverLatLng = e.latlng;
  hoverFrame ||= requestAnimationFrame(() => {
    hoverFrame = 0;
    map.getContainer().classList.toggle("over-feature", featureAt(hoverLatLng) !== null);
  });
});

// ---------- Events ----------
$("year").addEventListener("input", (e) => { stop(); showYear(+e.target.value); });
$("threshold").addEventListener("input", (e) => setThreshold(+e.target.value));
$("play").addEventListener("click", () => (state.playing ? stop() : play()));
$("speed").addEventListener("click", () => {
  state.speed = SPEEDS[(SPEEDS.indexOf(state.speed) + 1) % SPEEDS.length];
  $("speed").textContent = `${state.speed}×`;
  $("speed").title = `${state.speed} year${state.speed === 1 ? "" : "s"} per second`;
  if (state.playing) play();
});
$("layers-btn").addEventListener("click", () => {
  const open = $("layers").hidden;
  $("layers").hidden = !open;
  $("layers-btn").setAttribute("aria-expanded", open);
});
for (const input of document.querySelectorAll('input[name="basemap"]')) {
  input.addEventListener("change", (e) => setBasemap(e.target.value));
}
$("fellings-toggle").addEventListener("change", (e) => setOverlay("felling", e.target.checked));
$("detections-toggle").addEventListener("change", (e) => setOverlay("detection", e.target.checked));
$("boundary-toggle").addEventListener("change", (e) => setBoundary(e.target.checked));
$("opacity").addEventListener("input", (e) => {
  state.opacity = +e.target.value;
  cutLayer(state.year).setOpacity(state.opacity);
});
$("stats-btn").addEventListener("click", () => {
  select(state.selection?.kind === "municipality" ? null : { kind: "municipality" });
});
$("panel-close").addEventListener("click", () => select(null));
$("region").addEventListener("change", (e) => {
  // A different area has its own data and view: start afresh there.
  location.hash = e.target.value === DEFAULT_REGION ? "" : `r=${e.target.value}`;
  location.reload();
});
$("p-chip").addEventListener("click", () => $("p-chip").classList.toggle("paused"));
$("about-btn").addEventListener("click", () => $("about").showModal());
$("notice-more").addEventListener("click", () => $("about").showModal());
$("notice-close").addEventListener("click", () => { $("notice").hidden = true; });
$("hint-close").addEventListener("click", retireHint);
$("about").addEventListener("click", (e) => { if (e.target === $("about")) $("about").close(); });
map.on("click", async (e) => {
  if (!$("layers").hidden) {
    $("layers").hidden = true;
    $("layers-btn").setAttribute("aria-expanded", false);
    return;
  }
  await loadFeatures();
  const hit = featureAt(e.latlng);
  if (hit) {
    stop();
    select(hit, { zoom: true });
  } else if (state.selection && state.selection.kind !== "municipality") {
    select(null);
  }
});
document.addEventListener("keydown", (e) => {
  if ($("about").open) return;
  if (e.key === "ArrowRight") { stop(); step(1); e.preventDefault(); }
  else if (e.key === "ArrowLeft") { stop(); step(-1); e.preventDefault(); }
  else if (e.key === " ") { state.playing ? stop() : play(); e.preventDefault(); }
  else if (e.key === "Escape") select(null);
});
enableSheetDrag($("panel"));

// Keep Leaflet's bottom controls and the phone sheet above the control bar.
new ResizeObserver(() => {
  document.documentElement.style.setProperty("--controls-h", `${isWide() ? 0 : $("controls").offsetHeight}px`);
}).observe($("controls"));

init().catch((err) => {
  console.error(err);
  document.body.insertAdjacentHTML("beforeend", `<p class="notice">Could not load map data.</p>`);
});
