/* Bar Tracker companion app -- Web Bluetooth + IndexedDB, no build step, no libraries.
 * Android: Chrome.  iPhone: Bluefy browser (Safari has no Web Bluetooth).
 * Protocol + math: README.md sections 2-3. */
'use strict';

const SVC = '8c3f0001-5e7a-4b1e-9d2c-6a1f0b0c7e01';
const RX  = '8c3f0002-5e7a-4b1e-9d2c-6a1f0b0c7e01';   // app -> tracker (write)
const TX  = '8c3f0003-5e7a-4b1e-9d2c-6a1f0b0c7e01';   // tracker -> app (notify)
const OTA = '8c3f0004-5e7a-4b1e-9d2c-6a1f0b0c7e01';   // firmware image chunks (fw 3.4+)

// Starting RPE-model values per lift (README 2.6). mvt: m/s at 1RM, d: m/s lost per rep, k: m/s per %1RM
const DEFAULT_LIFTS = [
  { name: 'squat',    mvt: 0.30, d: 0.035, k: 0.0137 },
  { name: 'bench',    mvt: 0.17, d: 0.040, k: 0.0150 },
  { name: 'deadlift', mvt: 0.15, d: 0.030, k: 0.0125 },
];

// Starting values for any lift name -- same table and matching order as firmware rpe.h liftDefaults()
const NAME_DEFAULTS = [
  ['bench', 0.17, 0.0150], ['chest', 0.17, 0.0150], ['front', 0.28, 0.0135],
  ['squat', 0.30, 0.0137], ['leg', 0.30, 0.0137],
  ['dead', 0.15, 0.0125], ['sumo', 0.15, 0.0125], ['rdl', 0.15, 0.0125],
  ['thrust', 0.25, 0.0120], ['row', 0.45, 0.0110], ['ohp', 0.19, 0.0130],
  ['overhead', 0.19, 0.0130], ['press', 0.19, 0.0130],
];
function liftDefaults(name) {
  const n = String(name || '').toLowerCase(), hit = NAME_DEFAULTS.find(([key]) => n.includes(key));
  return { mvt: hit ? hit[1] : 0.30, k: hit ? hit[2] : 0.0137, d: 0.035, cal: false };
}

const $ = (id) => document.getElementById(id);
const fmt = (x, n = 2) => (x == null || isNaN(x) ? '–' : Number(x).toFixed(n));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let toastTimer;
function toast(msg, ms = 2500) {
  const t = $('toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}

/* =====================================================================
 *  Storage (IndexedDB): reps + key/value settings
 * ===================================================================== */
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('bartracker', 1);
      r.onupgradeneeded = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains('reps')) db.createObjectStore('reps', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'k' });
      };
      r.onsuccess = () => { DB.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  tx(store, mode, fn) {
    return new Promise((res, rej) => {
      const t = DB.db.transaction(store, mode), s = t.objectStore(store);
      const out = fn(s);
      t.oncomplete = () => res(out && 'result' in out ? out.result : out);
      t.onerror = () => rej(t.error);
    });
  },
  put: (store, obj) => DB.tx(store, 'readwrite', (s) => s.put(obj)),
  get: (store, key) => DB.tx(store, 'readonly', (s) => s.get(key)),
  del: (store, key) => DB.tx(store, 'readwrite', (s) => s.delete(key)),
  all: (store) => DB.tx(store, 'readonly', (s) => s.getAll()),
  clear: (store) => DB.tx(store, 'readwrite', (s) => s.clear()),
};
const repKey = (r) => (r.demo ? 'demo-' : '') + r.boot + '-' + r.id;

/* =====================================================================
 *  App state
 * ===================================================================== */
const S = {
  settings: { lifts: JSON.parse(JSON.stringify(DEFAULT_LIFTS)), lift: 'squat', cursor: 0 },
  reps: new Map(),          // key -> rep record (cache of the DB)
  status: null,             // last {"t":"st"} from the tracker
  link: null,               // BleLink or DemoLink
  linkState: 'off',         // off | connecting | on | reconnecting
  syncing: false,
  maxSeen: 0,
  live: [],                 // {t, p, v, s} for the live chart
  openSets: new Set(),      // history sets the user has expanded (kept open across re-renders)
  lastIgn: '',
};
const liftCfg = (name) => S.settings.lifts.find((l) => l.name === name) || { ...liftDefaults(name), name };
const saveSettings = () => DB.put('kv', { k: 'settings', v: S.settings });
const effLift = (r) => r.liftEdit || r.lift;

/* ---- weight units: everything is STORED in kg (tracker + database); shown in kg or lb ---- */
const LB_PER_KG = 2.20462;
const unit = () => S.settings.unit || 'kg';
const other = () => (unit() === 'kg' ? 'lb' : 'kg');
const num1 = (x) => String(Math.round(x * 10) / 10);                     // 142.88 -> "142.9", 140 -> "140"
const kgTo = (kg, u) => (u === 'lb' ? kg * LB_PER_KG : kg);
const toKg = (x, u) => (u === 'lb' ? x / LB_PER_KG : x);
const wtIn = (kg) => (kg > 0 ? num1(kgTo(kg, unit())) : '');            // value for an input box
const wtFromInput = (v) => { const x = parseFloat(v); return isNaN(x) || x <= 0 ? 0 : toKg(x, unit()); };
const wt = (kg) => (kg > 0 ? `${num1(kgTo(kg, unit()))} ${unit()} (${num1(kgTo(kg, other()))} ${other()})` : `? ${unit()}`);
const wtShort = (kg) => (kg > 0 ? `${num1(kgTo(kg, unit()))} ${unit()}` : `? ${unit()}`);
function showConv(inputId, convId) {                                       // "= 142.9 kg" under a box
  const kg = wtFromInput($(inputId).value);
  $(convId).textContent = kg > 0 ? `= ${num1(kgTo(kg, other()))} ${other()}` : '';
}
function applyUnitUi() {
  document.querySelectorAll('.u').forEach((s) => (s.textContent = unit()));
  document.querySelectorAll('input.wt').forEach((i) => (i.step = unit() === 'lb' ? '5' : '2.5'));
  document.querySelectorAll('.seg button').forEach((b) => b.classList.toggle('active', b.dataset.unit === unit()));
}
const effLoad = (r) => (r.loadEdit != null ? r.loadEdit : r.load);

/* =====================================================================
 *  RPE model -- identical to firmware rpe.h (v3: estRpeSet)
 *    RIR = (v - MVT) / d,  RPE = 10 - RIR  (5..10, nearest 0.5), averaged with rep counting
 * ===================================================================== */
function perRepLoss(p) {
  if (p.cal || !(p.k > 0)) return p.d;
  return 2.78 * p.k;                                   // Brzycki: 2.78 %1RM per rep x m/s per %1RM
}
// vRef = fastest of the last 3 earlier reps in the set, gaps = how many reps ago (blends in this set's own slowdown)
const baseLoss = (p) => { const d = perRepLoss(p); return d > 0.005 ? d : 0.035; };
function rpeFromSpeed(v, p, vRef = 0, gaps = 0) {      // unrounded, like rpe.h rpeFromSpeed()
  let d = baseLoss(p);
  if (gaps >= 2 && vRef > v) {
    const dObs = Math.min(0.15, Math.max(0.01, (vRef - v) / gaps));
    const prior = p.cal ? 8 : 4;                       // the prior counts as this many reps
    d = (prior * d + gaps * dObs) / (prior + gaps);
  }
  return 10 - (v - p.mvt) / d;
}
function finishRpe(rpe) {
  if (!(rpe >= 5)) rpe = 5;
  if (rpe > 10) rpe = 10;
  return Math.round(rpe * 2) / 2;
}

// v3 -- rpe.h estRpeSet(): rep counting from the set's fastest rep + earlier sets of this session at
// >= 90 % of this load (a set whose 1RM estimate disagrees by > 12 % is ignored), averaged with the above.
const RIR_PER_PCT = 0.0278;
function pctOfMax(v, p) { const q = 1 - (v - p.mvt) * RIR_PER_PCT / baseLoss(p); return Math.min(1.05, Math.max(0.3, q)); }
function estRpeSet(v, liftName, vRef, gaps, n, vBest, load, prev) {
  const p = liftCfg(liftName), speed = rpeFromSpeed(v, p, vRef, gaps);
  if (!(vBest > 0) || n < 1) return finishRpe(speed);
  let q = pctOfMax(vBest, p);
  if (load > 0) {
    const ec = load / q; let sw = 1, se = ec;
    for (const s of prev) {
      if (!(s.best > 0) || !(s.load >= 0.9 * load)) continue;
      const e = s.load / pctOfMax(s.best, p);
      if (Math.abs(e / ec - 1) > 0.12) continue;       // mislabelled warm-up / bad set
      const w = (s.load / load) ** 8; sw += w; se += w * e;
    }
    q = load / (se / sw);
  }
  const rir = (1 - q) / RIR_PER_PCT + 1 - n;
  return finishRpe(0.5 * (speed + (10 - rir)));
}

// This session's sets, oldest first: { boot, set, lift, load, best }. Rebuilt once per render pass.
let SESC = null;
function sessionSets(r) {
  if (!SESC) { SESC = new Map(); queueMicrotask(() => { SESC = null; }); }
  const sk = (r.demo ? 'demo-' : '') + r.ses;
  if (!SESC.has(sk)) {
    const sets = new Map();
    for (const x of S.reps.values()) {
      if (x.ses !== r.ses || !!x.demo !== !!r.demo) continue;
      const k = x.boot + '-' + x.set;
      if (!sets.has(k)) sets.set(k, []);
      sets.get(k).push(x);
    }
    SESC.set(sk, [...sets.values()].map((reps) => {
      reps.sort((a, b) => a.id - b.id);
      return { boot: reps[0].boot, set: reps[0].set, first: reps[0].id, lift: effLift(reps[0]), load: effLoad(reps[0]), best: Math.max(...reps.map((x) => x.mcv)) };
    }).sort((a, b) => a.first - b.first));
  }
  return SESC.get(sk);
}
const SES_MAX = 32;                                    // the tracker remembers this many sets per session
function repRpe(r) {                                  // same inputs the tracker uses (rpe.h / onRep)
  const set = setReps(r.boot, r.set, r.demo), i = set.findIndex((x) => x.key === r.key);
  let vRef = 0, gaps = 0;
  for (let g = 1; g <= 3 && i - g >= 0; g++) if (set[i - g].mcv > vRef) { vRef = set[i - g].mcv; gaps = g; }
  const lift = effLift(r), all = sessionSets(r);
  const cur = all.findIndex((s) => s.boot === r.boot && s.set === r.set);
  const prev = all.slice(Math.max(0, cur - (SES_MAX - 1)), Math.max(0, cur)).filter((s) => s.lift === lift);
  const vBest = Math.max(...set.slice(0, i + 1).map((x) => x.mcv));
  return estRpeSet(r.mcv, lift, vRef, gaps, i + 1, vBest, effLoad(r) || 0, prev);
}

// Fit MVT and d from the sets you rated:  v = MVT + d * RIR.
// Anchored to the research values (MVT +/-0.05 m/s, d +/-0.008 m/s per rep, speed scatter 0.025 m/s; a Bayesian
// line fit): your sets move the line as far as they can show. Easy sets (RPE 6-8) pin down how fast you move at a
// given effort; where they can't show the slope near failure, the research slope fills in. So no max-effort sets are
// needed and one rated set already helps. Simulated (3.17): RPE error 1.03 uncalibrated -> 0.57 after one set at
// RPE 6-8, 0.47 after three; a plain fit needed sets up to RPE 10 and still did worse (0.66 with three).
function calibrate(liftName, src = 'tracker') {
  const pts = [...S.reps.values()]
    .filter((r) => effLift(r) === liftName && r.actualRpe != null && !r.demo)
    .sort((a, b) => (b.ts || 0) - (a.ts || 0) || b.id - a.id).slice(0, 30)     // newest 30: you change as you get stronger
    .map((r) => ({ x: 10 - r.actualRpe, y: r.mcv }));
  const n = pts.length;
  if (!n) return { ok: false, n: 0 };
  const L = liftCfg(liftName), def = DEFAULT_LIFTS.find((x) => x.name === L.name) || liftDefaults(L.name);
  const m0 = def.mvt, d0 = 2.78 * def.k, sr = 0.025, pm = (sr / 0.05) ** 2, pd = (sr / 0.008) ** 2;
  let a11 = pm, a12 = 0, a22 = pd, b1 = pm * m0, b2 = pd * d0;
  for (const p of pts) { a11 += 1; a12 += p.x; a22 += p.x * p.x; b1 += p.y; b2 += p.x * p.y; }
  const det = a11 * a22 - a12 * a12, mvt = (b1 * a22 - a12 * b2) / det, d = (a11 * b2 - a12 * b1) / det;
  if (!(d > 0.01) || d > 0.12 || !(mvt > 0.03) || mvt > 0.8) return { ok: false, n, bad: true };
  L.d = +d.toFixed(4); L.mvt = +mvt.toFixed(3); L.cal = true; L.calSrc = src; L.calAt = Date.now(); L.calN = n;
  return { ok: true, n, d: L.d, mvt: L.mvt };
}

/* =====================================================================
 *  Calibrate from a training log (CSV / Excel / pasted rows) -- no tracker sets needed
 *
 *  Any log with lift, weight, reps and RPE (or RIR) per set:
 *    reps to failure  RTF = reps + RIR,  and  weight = e1RM x (1 - b x (RTF - 1))
 *    A weighted least-squares fit (recent sets count more) gives YOUR e1RM and b, the %1RM
 *    each rep in reserve is worth (Brzycki's average is 2.78 %). Then d = b x 100 x k.
 *  If the log also has bar speeds (this app's CSV export, other VBT apps), speed vs RIR is
 *  fitted directly: v = MVT + d x RIR, the same fit as "Calibrate from my RPEs".
 *  Without speeds MVT stays the research value: a few RPEs logged with the tracker fix that.
 * ===================================================================== */
const IMP = { rows: null, result: null };

function splitCsv(text) {
  const first = text.split(/\r?\n/).find((l) => l.trim()) || '';
  const delim = ['\t', ';', ','].map((d) => [d, first.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return { rows: rows.filter((r) => r.some((x) => String(x).trim())), delim };
}

async function loadXlsx() {
  if (window.XLSX) return window.XLSX;
  await new Promise((res, rej) => {
    const sc = document.createElement('script');
    sc.src = 'xlsx.full.min.js';                       // SheetJS, shipped with the app, loaded only when needed
    sc.onload = res; sc.onerror = () => rej(new Error('Excel reader missing (xlsx.full.min.js); or save the sheet as CSV'));
    document.head.appendChild(sc);
  });
  return window.XLSX;
}

async function readLogFile(file) {
  if (/\.(xlsx|xls|ods)$/i.test(file.name)) {
    const X = await loadXlsx();
    const wb = X.read(await file.arrayBuffer(), { type: 'array', cellDates: true });
    let all = [];                                     // every sheet whose header looks like a log
    for (const name of wb.SheetNames) {
      const rows = X.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: false, dateNF: 'yyyy-mm-dd' });
      if (rows.length > 1) all = all.concat(parseLog(rows, ','));
    }
    return all;
  }
  const { rows, delim } = splitCsv(await file.text());
  return parseLog(rows, delim);
}

const numIn = (v, decComma) => {
  if (v == null) return NaN;
  let s = String(v).trim(); if (decComma) s = s.replace(',', '.');
  const m = s.match(/-?\d+(?:\.\d+)?/); return m ? parseFloat(m[0]) : NaN;
};

// header row -> which column is what (first row that names a weight and reps column)
function parseLog(rows, delim) {
  const decComma = delim === ';';
  let hi = rows.findIndex((r) => r.some((x) => /weight|load|kg|lb/i.test(x)) && r.some((x) => /rep/i.test(x)));
  if (hi < 0) return [];
  const H = rows[hi].map((x) => String(x || '').toLowerCase().trim());
  const col = (re, not) => H.findIndex((x) => re.test(x) && !(not && not.test(x)));
  const C = {
    lift: col(/lift|exercise|movement|^name$/), date: col(/date|day|time/),
    w: col(/weight|load|^kg$|^lbs?$|load_kg/, /load_lb|e1rm|1rm|bodyweight|bw/), wlb: col(/load_lb/),
    unit: col(/^unit/), reps: col(/^reps?$|rep(s)? done|^n$|reps/, /est|target|in reserve/),
    rpe: col(/actual_rpe|actual rpe|^rpe$|rpe/, /est|target|plan/), rir: col(/rir|in reserve/, /target|plan/),
    v: col(/mcv|velocity|speed|m\/s|mean vel/, /peak|max|min/),
  };
  if (C.lift < 0 || (C.w < 0 && C.wlb < 0) || C.reps < 0 || (C.rpe < 0 && C.rir < 0)) return [];
  const headUnit = C.w >= 0 && /lb/.test(H[C.w]) ? 'lb' : C.w >= 0 && /kg/.test(H[C.w]) ? 'kg' : null;
  const out = [];
  for (const r of rows.slice(hi + 1)) {
    const lift = String(r[C.lift] || '').trim(); if (!lift) continue;
    let reps = r[C.reps] != null ? String(r[C.reps]) : '';
    const sx = reps.match(/(\d+)\s*[x×]\s*(\d+)/); reps = sx ? +sx[2] : numIn(reps, decComma);   // "3x5" = 5 reps
    let rpe = C.rpe >= 0 ? numIn(r[C.rpe], decComma) : NaN;
    if (!(rpe >= 5 && rpe <= 10) && C.rir >= 0) { const rir = numIn(r[C.rir], decComma); if (rir >= 0 && rir <= 5) rpe = 10 - rir; }
    let w, unitCell = '';
    if (C.w >= 0) { w = numIn(r[C.w], decComma); unitCell = String(r[C.w] || '') + ' ' + String(C.unit >= 0 ? r[C.unit] || '' : ''); }
    let u = /lb/i.test(unitCell) ? 'lb' : /kg/i.test(unitCell) ? 'kg' : headUnit;
    if (!(w > 0) && C.wlb >= 0) { w = numIn(r[C.wlb], decComma); u = 'lb'; }
    const v = C.v >= 0 ? numIn(r[C.v], decComma) : NaN;
    const t = C.date >= 0 ? Date.parse(r[C.date]) : NaN;
    if (!(w > 0) || !(reps >= 1 && reps <= 20) || !(rpe >= 5 && rpe <= 10)) continue;
    out.push({ lift, w, u, reps, rpe, v: v > 0.02 && v < 2.5 ? v : NaN, t: isNaN(t) ? null : t });
  }
  return out;
}

// exercise name -> one of the app's lifts (longest name contained wins: "front squat" before "squat")
function matchLift(name) {
  const n = name.toLowerCase();
  const hits = S.settings.lifts.filter((L) => n.includes(L.name)).sort((a, b) => b.name.length - a.name.length);
  if (hits.length) return hits[0].name;
  if (/bench/.test(n)) return liftCfg('bench') && 'bench';
  if (/dead|dl\b/.test(n)) return 'deadlift';
  return null;
}

function fitLog(sets, k) {
  const now = Date.now();
  const pts = sets.map((s) => ({ x: s.reps + (10 - s.rpe) - 1, y: s.kg, wt: s.t ? Math.pow(0.5, Math.max(0, now - s.t) / (42 * 864e5)) : 1 }))
    .filter((p) => p.x <= 12);                          // 13+ reps to failure: too far from a max to say much
  if (pts.length < 2) return null;
  const W = pts.reduce((a, p) => a + p.wt, 0), mx = pts.reduce((a, p) => a + p.wt * p.x, 0) / W, my = pts.reduce((a, p) => a + p.wt * p.y, 0) / W;
  let sxy = 0, sxx = 0;
  for (const p of pts) { sxy += p.wt * (p.x - mx) * (p.y - my); sxx += p.wt * (p.x - mx) ** 2; }
  let E, b, fitted = false;
  if (sxx > 0.5 * W && pts.length >= 3) {             // a real spread of rep ranges / RPEs: fit both
    const slope = sxy / sxx; E = my - slope * mx; b = -slope / E; fitted = b >= 0.015 && b <= 0.045 && E > 0;
  }
  if (!fitted) { b = 0.0278; E = pts.reduce((a, p) => a + p.wt * p.y / (1 - b * p.x), 0) / W; }   // Brzycki average
  return { e1rm: E, b, fitted, n: pts.length, d: +(b * 100 * k).toFixed(4) };
}

function fitSpeed(sets) {
  const pts = sets.filter((s) => s.v > 0).map((s) => ({ x: 10 - s.rpe, y: s.v }));
  if (pts.length < 3 || new Set(pts.map((p) => p.x)).size < 2) return null;
  const n = pts.length, mx = pts.reduce((a, p) => a + p.x, 0) / n, my = pts.reduce((a, p) => a + p.y, 0) / n;
  let sxy = 0, sxx = 0;
  for (const p of pts) { sxy += (p.x - mx) * (p.y - my); sxx += (p.x - mx) ** 2; }
  const d = sxy / sxx, mvt = my - d * mx;
  return d > 0.005 && d < 0.2 && mvt > 0.03 && mvt < 0.8 ? { d: +d.toFixed(4), mvt: +mvt.toFixed(3), n } : null;
}

function analyzeLog(rows) {
  const fallbackUnit = $('impUnit').value === 'auto' ? unit() : $('impUnit').value;
  const by = new Map(), skipped = new Map(), names = new Map();
  for (const r of rows) {
    const lift = matchLift(r.lift);
    if (!lift) { skipped.set(r.lift, (skipped.get(r.lift) || 0) + 1); continue; }
    const kg = toKg(r.w, r.u || fallbackUnit);
    if (!by.has(lift)) by.set(lift, []);
    by.get(lift).push({ ...r, kg });
    if (!names.has(lift)) names.set(lift, new Set());
    names.get(lift).add(r.lift.trim().toLowerCase());
  }
  const res = [];
  for (const [lift, sets] of by) {
    const L = liftCfg(lift), log = fitLog(sets, L.k), speed = fitSpeed(sets);
    if (log || speed) res.push({ lift, sets: sets.length, log, speed, use: true, names: [...names.get(lift)] });
  }
  return { res, skipped: [...skipped.entries()] };
}

function renderImport() {
  const R = IMP.result, el = $('impResult');
  if (!R) { el.innerHTML = ''; $('btnImpApply').style.display = 'none'; return; }
  if (!R.res.length) {
    el.innerHTML = `<p class="small">No usable sets found. Each set needs a lift name, weight, reps and an RPE or RIR. ${R.skipped.length ? 'Unmatched lift names: ' + R.skipped.map(([n, c]) => `${n} (${c})`).join(', ') + '. Add them under Lifts with the same name, then import again.' : ''}</p>`;
    $('btnImpApply').style.display = 'none'; return;
  }
  el.innerHTML = R.res.map((x, i) => {
    const L = liftCfg(x.lift), lines = [];
    if (x.log) lines.push(`e1RM <b>${wtShort(x.log.e1rm)}</b> · ${x.log.fitted ? `<b>${(x.log.b * 100).toFixed(1)} %</b> of 1RM per rep in reserve` : `per-rep value: average (2.78 %) - log a wider range of reps/RPEs to personalize`}`);
    if (x.speed) lines.push(`From bar speeds: MVT <b>${x.speed.mvt} m/s</b> (was ${L.mvt}), d <b>${x.speed.d}</b> m/s per rep`);
    else if (x.log) lines.push(`d <b>${x.log.d}</b> m/s per rep (was ${perRepLoss(L).toFixed(4)}) · MVT stays ${L.mvt} m/s (no speeds in the log)`);
    return `<label class="check improw"><input type="checkbox" data-i="${i}" ${x.use ? 'checked' : ''}><span><b>${x.lift}</b> <span class="muted small">${x.sets} sets: ${x.names.join(', ')}</span><br><span class="small">${lines.join('<br>')}</span></span></label>`;
  }).join('') + (R.skipped.length ? `<p class="muted small">Skipped (no matching lift): ${R.skipped.map(([n, c]) => `${n} (${c})`).join(', ')}</p>` : '');
  el.querySelectorAll('input[type=checkbox]').forEach((cb) => (cb.onchange = () => { R.res[+cb.dataset.i].use = cb.checked; }));
  $('btnImpApply').style.display = '';
}

async function importRows(rows) {
  IMP.rows = rows;
  IMP.result = analyzeLog(rows);
  renderImport();
}

async function applyImport() {
  const R = IMP.result; if (!R) return;
  const done = [];
  for (const x of R.res.filter((x) => x.use)) {
    const L = liftCfg(x.lift);
    if (x.log) L.e1rm = +x.log.e1rm.toFixed(1);
    if (x.speed) Object.assign(L, { mvt: x.speed.mvt, d: x.speed.d, cal: true, calSrc: 'logvel' });
    else if (x.log && x.log.fitted) Object.assign(L, { d: x.log.d, cal: true, calSrc: 'log' });
    done.push(x.lift);
  }
  await saveSettings(); sendLift(); renderLifts(); renderLiftSelects();
  IMP.result = null; renderImport();
  toast(done.length ? `Calibrated from your log: ${done.join(', ')}` : 'Nothing applied', 4000);
}

// Save a text file: phone share sheet first (iPhone/Bluefy can't download blobs), then a normal download
async function saveText(name, text, type = 'text/csv') {
  const file = new File([text], name, { type });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file] }); return true; }
  } catch (e) { if (e.name === 'AbortError') return true; }   // user closed the share sheet
  try {
    const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    return true;
  } catch { return false; }
}

const TEMPLATE_CSV = 'date,lift,weight,unit,reps,rpe,rir,velocity_mps\n2026-12-01,squat,140,kg,5,8,,\n2026-12-01,squat,150,kg,3,9,,\n2026-12-03,bench,100,kg,8,,2,\n2026-12-05,deadlift,405,lb,1,9.5,,0.21\n';
async function templateCsv() {
  if (!(await saveText('training_log_template.csv', TEMPLATE_CSV))) {
    $('impPasteBox').open = true; $('impPaste').value = TEMPLATE_CSV;   // last resort: show it to copy
    toast('Template shown in the paste box - copy it into a sheet', 4000);
  }
}

/* ---- enter sets by hand (saved on this phone until cleared) ---- */
const RPES = [5, 5.5, 6, 6.5, 7, 7.5, 8, 8.5, 9, 9.5, 10];
function newManualRow(prev) {
  return { lift: prev ? prev.lift : S.settings.lift, w: prev ? prev.w : '', reps: prev ? prev.reps : '', rpe: prev ? prev.rpe : '8', v: '', u: unit() };
}
function renderManual() {
  const rows = S.manualLog || [];
  const liftOpts = (sel) => S.settings.lifts.map((l) => `<option ${l.name === sel ? 'selected' : ''}>${l.name}</option>`).join('');
  const rpeOpts = (sel) => RPES.map((r) => `<option value="${r}" ${String(r) === String(sel) ? 'selected' : ''}>${r}</option>`).join('');
  $('manRows').innerHTML = rows.map((r, i) => `<div class="manrow" data-i="${i}">
      <select data-f="lift">${liftOpts(r.lift)}</select>
      <input data-f="w" type="number" inputmode="decimal" placeholder="${r.u}" value="${r.w}">
      <input data-f="reps" type="number" inputmode="numeric" placeholder="reps" value="${r.reps}">
      <select data-f="rpe">${rpeOpts(r.rpe)}</select>
      <input data-f="v" type="number" inputmode="decimal" step="0.01" placeholder="m/s" value="${r.v}">
      <button class="ghost manx" data-a="rm" aria-label="Remove set">✕</button></div>`).join('')
    || '<p class="muted small">No sets yet. Tap Add set.</p>';
  $('manCount').textContent = rows.length ? `${rows.length} set${rows.length > 1 ? 's' : ''}` : '';
  $('manRows').querySelectorAll('.manrow').forEach((el) => {
    const r = rows[+el.dataset.i];
    el.querySelectorAll('[data-f]').forEach((inp) => (inp.onchange = () => { r[inp.dataset.f] = inp.value; saveManual(); }));
    el.querySelector('[data-a=rm]').onclick = () => { rows.splice(+el.dataset.i, 1); saveManual(); renderManual(); };
  });
}
const saveManual = () => DB.put('kv', { k: 'manuallog', v: S.manualLog || [] });
function manualToRows() {
  return (S.manualLog || []).map((r) => ({ lift: r.lift, w: parseFloat(r.w), u: r.u || unit(), reps: parseInt(r.reps, 10),
    rpe: parseFloat(r.rpe), v: parseFloat(r.v) > 0.02 ? parseFloat(r.v) : NaN, t: null }))
    .filter((r) => r.w > 0 && r.reps >= 1 && r.reps <= 20 && r.rpe >= 5 && r.rpe <= 10);
}

/* =====================================================================
 *  Bluetooth link: JSON lines over one notify + one write characteristic
 * ===================================================================== */
class BleLink {
  constructor(onLine, onState) { this.onLine = onLine; this.onState = onState; this.buf = ''; this.dec = new TextDecoder(); this.wq = Promise.resolve(); this.want = false; }
  async connect() {
    if (!navigator.bluetooth) throw new Error('no-bt');
    this.device = await navigator.bluetooth.requestDevice({
      filters: [{ services: [SVC] }, { namePrefix: 'BarTracker' }], optionalServices: [SVC],
    });
    this.device.addEventListener('gattserverdisconnected', () => this.onDrop());
    this.want = true;
    await this.open();
  }
  async open() {
    this.onState('connecting');
    const server = await this.device.gatt.connect();
    const svc = await server.getPrimaryService(SVC);
    this.rx = await svc.getCharacteristic(RX);
    this.tx = await svc.getCharacteristic(TX);
    try { this.ota = await svc.getCharacteristic(OTA); } catch { this.ota = null; }   // older firmware: no updates
    this.buf = '';
    this.tx.addEventListener('characteristicvaluechanged', (e) => this.onData(e.target.value));
    await this.tx.startNotifications();
    this.onState('on');
  }
  onData(dv) {
    this.buf += this.dec.decode(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength), { stream: true });
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
      if (!line.trim()) continue;
      try { this.onLine(JSON.parse(line)); } catch { console.warn('bad line', line.slice(0, 80)); }
    }
  }
  async onDrop() {
    if (!this.want) { this.onState('off'); return; }
    this.onState('reconnecting');
    for (let attempt = 0; this.want; attempt++) {          // auto-reconnect while the page is open
      await sleep(Math.min(1000 + attempt * 1000, 5000));
      if (!this.want) break;
      try { await this.open(); return; } catch { /* tracker off / out of range: keep trying */ }
    }
  }
  send(obj) {                                              // GATT writes must not overlap: chain them
    const data = new TextEncoder().encode(JSON.stringify(obj));
    this.wq = this.wq.then(() => {
      if (!this.rx || !this.device.gatt.connected) return;
      return (this.rx.writeValueWithResponse ? this.rx.writeValueWithResponse(data) : this.rx.writeValue(data));
    }).catch((e) => console.warn('write failed', e));
    return this.wq;
  }
  async otaWrite(bytes) {                                  // one firmware chunk (no response = fast)
    const c = this.ota;
    if (!c || !this.device.gatt.connected) throw new Error('tracker disconnected');
    return c.writeValueWithoutResponse ? c.writeValueWithoutResponse(bytes) : c.writeValue(bytes);
  }
  disconnect() { this.want = false; if (this.device && this.device.gatt.connected) this.device.gatt.disconnect(); this.onState('off'); }
}

/* Demo: pretends to be a tracker using real records generated by the firmware code.
 * First 5 reps act as an offline session waiting in flash; the rest are "lifted live". */
class DemoLink {
  constructor(onLine, onState) { this.onLine = onLine; this.onState = onState; this.timers = []; this.lastId = 0; }
  async connect() {
    this.onState('connecting'); await sleep(400); this.onState('on');
    const now = Date.now() / 1000;
    this.reps = DEMO_REPS.map((r, i) => ({ ...r, demo: true, ts: Math.round(now - 3600 + i * 40) }));
    this.stored = this.reps.slice(0, 5); this.liveQ = this.reps.slice(5); this.lastId = this.stored.at(-1).id;
    this.up = 600000; this.status();
    this.timers.push(setInterval(() => this.status(), 2000));
    this.playNext(2500);
  }
  emit(m) { setTimeout(() => this.onLine(JSON.parse(JSON.stringify(m))), 0); }
  status() {
    this.up += 2000;
    const r = this.cur;
    this.emit({ t: 'st', fw: '3.0-demo', boot: 3, up: this.up, bat: 78, mv: 3920, sensor: 1, fsU: 48000, fsT: 1441792,
      last: this.lastId, acked: this.acked || 0, lift: r ? r.lift : 'squat', load: r ? r.load : 140, e1rm: r ? r.e1rm : 180,
      set: r ? r.set : 1, n: r ? r.n : 0, best: 0, vl: r ? r.vl : 0, rpe: r ? r.rpe : 0, sync: 0, timeOk: 1, demo: 1 });
  }
  send(o) {
    if (o.c === 'sync') {
      const list = this.stored.filter((r) => r.id > o.after);
      this.emit({ t: 'sync', after: o.after });
      list.forEach((r, i) => setTimeout(() => this.onLine({ ...r }), 150 + i * 120));
      setTimeout(() => this.onLine({ t: 'syncdone', n: list.length, last: this.lastId }), 200 + list.length * 120);
    } else if (o.c === 'ack') this.acked = o.id;
    else if (o.c === 'undo' && this.cur) { this.lastId++; this.emit({ id: this.lastId, t: 'del', boot: 3, of: this.cur.id }); }
    return Promise.resolve();
  }
  playNext(delay) {
    if (!this.liveQ.length) { this.cycle = (this.cycle || 0) + 1; this.liveQ = this.reps.slice(5).map((r) => ({ ...r, set: r.set + 10 * this.cycle })); }
    const r = this.liveQ.shift();
    const d = r.tr.d, T = d.at(-1)[0];
    const t0 = Date.now() + delay;
    const tick = setInterval(() => {
      const t = Date.now() - t0;
      if (t < 0) { this.emit({ t: 'l', p: 0, v: 0, s: 0 }); return; }
      if (t > T) {
        clearInterval(tick);
        this.lastId++; this.cur = { ...r, id: this.lastId, ts: Math.round(Date.now() / 1000), up: this.up };
        this.stored.push(this.cur); this.emit(this.cur);
        this.playNext(r.lift === 'deadlift' ? 2500 : 1500);
        return;
      }
      let i = d.findIndex((k) => k[0] >= t); if (i < 0) i = d.length - 1;
      this.emit({ t: 'l', p: d[i][1], v: d[i][2], s: i >= r.tr.b ? 1 : 0 });
    }, 50);
    this.timers.push(tick);
  }
  disconnect() { this.timers.forEach((t) => { clearInterval(t); clearTimeout(t); }); this.onState('off'); }
}

/* =====================================================================
 *  Boot up / boot down: mecha HUD animation + synthesized sound on connect / disconnect
 *  (Web Audio, no sound files). Tap the overlay to skip. Off switch in the Tracker tab.
 * ===================================================================== */
const APP_VERSION = '3.22';
const FX = { ctx: null, timer: null, quiet: false, userConnect: false };
const fxOn = () => S.settings.bootFx !== false;
function audio() {                                     // must first be created inside a tap (iOS rule)
  try {
    if (!FX.ctx) FX.ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (FX.ctx.state === 'suspended') FX.ctx.resume();
  } catch { FX.ctx = null; }
  return FX.ctx;
}
function tone(t0, dur, f0, f1, type = 'sawtooth', vol = 0.12, cutoff = 2400) {
  const a = FX.ctx; if (!a) return;
  const o = a.createOscillator(), g = a.createGain(), lp = a.createBiquadFilter();
  o.type = type; lp.type = 'lowpass'; lp.frequency.value = cutoff;
  o.frequency.setValueAtTime(f0, t0); o.frequency.exponentialRampToValueAtTime(Math.max(f1, 20), t0 + dur);
  g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(vol, t0 + Math.min(0.03, dur / 4));
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  o.connect(lp); lp.connect(g); g.connect(a.destination); o.start(t0); o.stop(t0 + dur + 0.05);
}
function bootSound(up) {
  const a = audio(); if (!a || a.state !== 'running') return;
  const t = a.currentTime + 0.02;
  if (up) {
    tone(t, 0.55, 90, 900, 'sawtooth', 0.10, 1800);              // spin-up whine
    tone(t + 0.12, 0.45, 45, 180, 'square', 0.05, 400);          // reactor hum
    [1320, 1760, 1320, 2200].forEach((f, i) => tone(t + 0.6 + i * 0.07, 0.06, f, f, 'square', 0.05, 5000));   // HUD chirps
    [440, 660, 880].forEach((f) => tone(t + 0.95, 0.7, f, f * 1.003, 'triangle', 0.07, 6000));            // "online" chord
  } else {
    [880, 660].forEach((f, i) => tone(t + i * 0.08, 0.08, f, f, 'square', 0.05, 5000));                  // two blips
    tone(t + 0.15, 0.8, 700, 45, 'sawtooth', 0.10, 1500);        // spin-down
    tone(t + 0.85, 0.35, 70, 35, 'sine', 0.18, 300);             // thump
  }
}
// iPhone (Bluefy): the Bluetooth device sheet is still sliding away when the link comes up, and it
// covers the page. Wait until the page has focus again plus a beat for the sheet to clear (max 3 s).
const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function whenPickerGone(fn) {
  const t0 = Date.now(), minWait = IS_IOS ? 900 : 0;
  let focusAt = document.hasFocus() && !document.hidden ? t0 : 0;
  const tick = () => {
    const now = Date.now(), clear = document.hasFocus() && !document.hidden;
    if (clear && !focusAt) focusAt = now;
    if (!clear) focusAt = 0;
    if ((focusAt && now - t0 >= minWait && now - focusAt >= (IS_IOS ? 350 : 0)) || now - t0 > 3000) fn();
    else setTimeout(tick, 80);
  };
  tick();
}

function bootFx(up, force) {
  // after you tap Connect it always plays; automatic reconnects/drops only while the app is on screen
  if (!force && (!fxOn() || FX.quiet || (document.hidden && !FX.userConnect))) return;
  FX.userConnect = false;
  const el = $('boot');
  clearTimeout(FX.timer);
  el.className = 'boot ' + (up ? 'up' : 'down');
  $('bootTitle').textContent = up ? 'SYSTEM ONLINE' : 'LINK TERMINATED';
  $('bootSub').textContent = up
    ? (S.link instanceof DemoLink ? 'DEMO UNIT // SIMULATION' : 'BAR TRACKER // IMU SYNC // BLE LINK')
    : 'SAVING STATE // POWERING DOWN';
  const lines = up ? ['IMU ......... OK', 'DRIFT ZERO ... OK', 'REP LOG ...... OK', 'LINK ........ GREEN']
                   : ['LINK ........ OFF', 'TRACKER KEEPS RECORDING'];
  $('bootLines').innerHTML = lines.map((l, i) => `<div style="animation-delay:${(up ? 0.35 : 0.1) + i * 0.12}s">${l}</div>`).join('');
  el.style.display = 'flex';
  void el.offsetWidth; el.classList.add('run');
  bootSound(up);
  if (navigator.vibrate) navigator.vibrate(up ? [30, 60, 30] : [80]);
  FX.timer = setTimeout(() => { el.style.display = 'none'; el.className = 'boot'; }, up ? 1900 : 1500);
}

/* =====================================================================
 *  Messages from the tracker
 * ===================================================================== */
// If the tracker's memory was wiped (reflashed with "erase flash", or a different tracker), its rep ids,
// boot and session numbers restart at 1: below this phone's sync cursor, and clashing with reps already
// stored here. Each such reset starts a new "generation": cursor back to 0, and its boot/session numbers
// are offset so old and new reps never share a key.
const GEN_OFF = 100000;
const real = () => S.link && !(S.link instanceof DemoLink);

async function handleMsg(m) {
  if (m.t === 'st' && !S.status && real()) {          // first status after connecting: sync from here
    if (m.last < (S.settings.cursor || 0)) {
      S.settings.gen = (S.settings.gen || 0) + 1;
      S.settings.cursor = 0; S.maxSeen = 0;
      await saveSettings();
      toast('Tracker memory was reset - downloading all of its reps', 4000);
    }
    setTimeout(requestSync, 0);                        // after this status is stored
  }
  if (real() && S.settings.gen) {
    const off = S.settings.gen * GEN_OFF;
    if (m.boot != null) m.boot += off;
    if (m.ses != null) m.ses += off;
  }
  switch (m.t) {
    case 'st': {
      const first = !S.status, prev = S.status;
      S.status = m;
      if (real() && !m.sensor && (first || prev.sensor)) {          // fw 3.7 watchdog: motion sensor stopped answering
        toast('The tracker\'s motion sensor isn\'t responding, so reps can\'t count. It is restarting it. If the light stays yellow, the small cable inside the tracker is loose.', 10000);
      } else if (real() && m.sensor && prev && !prev.sensor) toast('Motion sensor is back. Reps count again.', 4000);
      // The tracker has reps this phone never received (e.g. the app was in the background while you
      // filmed the set: Bluetooth stayed up but the live messages were lost) -> fetch them from its log.
      if (!first && real() && m.last > S.maxSeen && !S.syncing && !m.sync && Date.now() - (S.lastSyncReq || 0) > 4000) requestSync();
      if (first) await fixTimestamps();
      renderTop(); renderTiles(); if (isView('device') && !FW.run) renderDevice();
      break;
    }
    case 'l':
      S.live.push({ t: performance.now(), p: m.p / 1000, v: m.v / 1000, s: m.s });
      if (S.live.length > 400) S.live.splice(0, S.live.length - 400);
      $('liveState').textContent = m.s ? 'lifting' : 'ready';
      $('liveState').classList.toggle('on', !!m.s);
      break;
    case 'rep': {
      const raw = m; m = cleanRep(raw);
      if (!m) { if (fin(raw.id)) S.maxSeen = Math.max(S.maxSeen, raw.id); break; }   // unusable record: skip it
      const isNew = await storeRep(m);
      if (m.id > S.maxSeen + 1 && S.maxSeen > 0 && !S.syncing && !m.demo) requestSync();   // missed one: catch up
      S.maxSeen = Math.max(S.maxSeen, m.id);
      if (isNew && !S.syncing) { S.currentSet = { boot: m.boot, set: m.set, demo: !!m.demo }; renderCurSet(); renderTiles(m); $('ignNote').textContent = ''; }
      uxOnRep(m, isNew);
      if (isView('history') && !S.syncing) renderHistory();
      break;
    }
    case 'del': {
      if (!fin(m.boot) || !fin(m.of)) break;
      const k = (S.link instanceof DemoLink ? 'demo-' : '') + m.boot + '-' + m.of;
      S.reps.delete(k); repsChanged(); await DB.del('reps', k);
      if (fin(m.id)) S.maxSeen = Math.max(S.maxSeen, m.id);
      renderCurSet(); renderTiles();
      break;
    }
    case 'upd': {                                     // fw 3.14: hindsight re-measured a rep -> better numbers for it
      if (!fin(m.boot) || !fin(m.of)) break;
      const k = (S.link instanceof DemoLink ? 'demo-' : '') + m.boot + '-' + m.of;
      const old = S.reps.get(k);
      const gap = fin(m.id) && m.id > S.maxSeen + 1 && S.maxSeen > 0;
      if (fin(m.id)) S.maxSeen = Math.max(S.maxSeen, m.id);
      if (gap && !S.syncing && real()) requestSync();  // missed something (the rep itself?): catch up from the log
      if (!old) break;                                 // not here (yet): the sync brings the rep and this correction again
      const r = cleanRep({ ...old, mcv: m.mcv, mpv: m.mpv, pv: m.pv, rom: m.rom, cd: m.cd, ed: m.ed, rpe: m.rpe, vl: m.vl, tr: m.tr, fix: 1 });
      if (!r) break;                                   // bad numbers: keep the original
      r.key = k;
      S.reps.set(k, r); repsChanged(); await DB.put('reps', r);
      if (!S.syncing) { renderCurSet(); renderTiles(); if (isView('history')) renderHistory(); }
      break;
    }
    case 'ign':
      m.why = String(m.why || 'movement').slice(0, 160);
      $('ignNote').textContent = 'ignored: ' + m.why;
      S.ignLog = [{ ts: Date.now(), why: m.why, rom: fin(m.rom) ? m.rom : 0, pv: fin(m.pv) ? m.pv : 0, spin: fin(m.spin) ? m.spin : 0 }, ...(S.ignLog || [])].slice(0, 30);
      DB.put('kv', { k: 'ignlog', v: S.ignLog });
      if (isView('device')) renderDevice();
      clearTimeout(S.ignT); S.ignT = setTimeout(() => ($('ignNote').textContent = ''), 6000);
      break;
    case 'sync':
      S.syncing = true; S.syncFrom = m.after || 0; renderTop();
      break;
    case 'ota':
      otaMsg(m);
      break;
    case 'syncdone':
      S.syncing = false;
      if (!fin(m.last) || m.last < 0) m.last = 0;
      if (!fin(m.n)) m.n = 0;
      if (!(S.link instanceof DemoLink)) {
        S.settings.cursor = Math.max(S.settings.cursor || 0, m.last);
        await saveSettings();
        S.link.send({ c: 'ack', id: S.settings.cursor });
      } else S.link.send({ c: 'ack', id: m.last });
      S.maxSeen = Math.max(S.maxSeen, m.last);
      if (m.n && !(real() && offerSyncedRatings(S.syncFrom || 0))) toast(`Synced ${m.n} rep${m.n > 1 ? 's' : ''} from the tracker`);
      renderTop(); renderHistory(); renderCurSet();
      break;
  }
}

// Every rep that enters the app (live, sync, backup restore, stored data) is checked here first (3.21). One bad record
// -- a flash line damaged by a power cut, a future firmware, a hand-edited backup -- used to break History, rating and
// export for good. Unusable reps (no id / speed / ROM) are dropped; missing details are filled in.
const fin = (x) => typeof x === 'number' && Number.isFinite(x);
function cleanRep(m) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  if (!fin(m.id) || m.id < 0 || !fin(m.boot) || m.boot < 0 || !(fin(m.mcv) && m.mcv > 0 && m.mcv < 5) || !(fin(m.rom) && m.rom > 0 && m.rom < 3)) return null;
  const r = { ...m };
  r.id = Math.round(r.id); r.boot = Math.round(r.boot);
  r.ses = fin(r.ses) ? Math.round(r.ses) : 0; r.set = fin(r.set) ? Math.round(r.set) : 0;
  r.n = fin(r.n) && r.n >= 1 ? Math.round(r.n) : 1;
  r.lift = typeof r.lift === 'string' && r.lift.trim() ? r.lift.slice(0, 24) : 'squat';
  for (const k of ['load', 'e1rm', 'ts', 'up', 'vl', 'ed', 'rpe']) if (!(fin(r[k]) && r[k] >= 0)) r[k] = 0;
  if (!(fin(r.mpv) && r.mpv > 0)) r.mpv = r.mcv;
  if (!(fin(r.pv) && r.pv > 0)) r.pv = r.mcv;
  if (!(fin(r.cd) && r.cd > 0)) r.cd = r.rom / r.mcv;
  const d = r.tr && Array.isArray(r.tr.d) ? r.tr.d.filter((k) => Array.isArray(k) && k.length >= 4 && fin(k[0]) && fin(k[1]) && fin(k[2]) && fin(k[3])) : [];
  const idx = (x) => (fin(x) ? Math.min(Math.max(0, Math.round(x)), d.length - 1) : 0);
  r.tr = d.length >= 2 ? { b: idx(r.tr.b), p: idx(r.tr.p), d }
                       : { b: 0, p: 1, d: [[0, 0, 0, 0], [Math.max(1, Math.round(r.cd * 1000)), Math.round(r.rom * 1000), 0, 0]] };   // no path: a straight line
  if (r.liftEdit != null && !(typeof r.liftEdit === 'string' && r.liftEdit.trim())) delete r.liftEdit;
  if (r.loadEdit != null && !(fin(r.loadEdit) && r.loadEdit > 0)) delete r.loadEdit;
  if (r.actualRpe != null && !(fin(r.actualRpe) && r.actualRpe >= 5 && r.actualRpe <= 10)) delete r.actualRpe;
  return r;
}

async function storeRep(r) {
  const key = repKey(r);
  const old = S.reps.get(key);
  if (!r.ts && S.status && S.status.boot === r.boot && !r.demo)        // recorded before the clock was set
    r.ts = Math.round(Date.now() / 1000 - (S.status.up - r.up) / 1000);
  const rec = { ...r, key };
  if (old) for (const f of ['actualRpe', 'liftEdit', 'loadEdit']) if (old[f] != null) rec[f] = old[f];   // keep your edits
  S.reps.set(key, rec); repsChanged();
  await DB.put('reps', rec);
  return !old;
}

async function fixTimestamps() {
  if (!S.status) return;
  for (const r of S.reps.values()) {
    if (!r.ts && !r.demo && r.boot === S.status.boot) {
      r.ts = Math.round(Date.now() / 1000 - (S.status.up - r.up) / 1000);
      await DB.put('reps', r);
    }
  }
}

function sendLift() {
  if (!S.link || S.linkState !== 'on') return;
  const L = liftCfg(S.settings.lift);
  S.link.send({ c: 'lift', name: L.name, mvt: L.mvt, d: L.d, k: L.k, cal: L.cal ? 1 : 0, load: L.load || 0, e1rm: L.e1rm || 0 });
}
function requestSync() {
  if (!S.link || S.linkState !== 'on') return;
  S.lastSyncReq = Date.now();
  S.link.send({ c: 'sync', after: S.link instanceof DemoLink ? 0 : S.settings.cursor || 0 });
}

async function onLinkState(st) {
  const was = S.linkState;
  S.linkState = st;
  renderTop();
  if (st === 'on' && was !== 'on') whenPickerGone(() => { if (S.linkState === 'on') bootFx(true); });
  else if ((st === 'off' || st === 'reconnecting') && was === 'on') bootFx(false);
  $('connectCard').style.display = st === 'off' ? '' : 'none';
  uxLinkState();
  if (st === 'on' && was !== 'on') {
    S.status = null;
    if (!(S.link instanceof DemoLink)) await dropDemoData();
    await S.link.send({ c: 'hi', time: Math.floor(Date.now() / 1000) });
    sendLift();
    if (S.link instanceof DemoLink) requestSync();   // a real tracker syncs once its first status arrives
  }
}

async function connect(demo) {
  audio();                                            // unlock sound while we're inside the tap
  FX.userConnect = true;
  if (S.link) { FX.quiet = true; S.link.disconnect(); FX.quiet = false; }   // swapping links: no boot-down
  S.link = demo ? new DemoLink(handleMsg, onLinkState) : new BleLink(handleMsg, onLinkState);
  try { await S.link.connect(); }
  catch (e) {
    S.link = null; onLinkState('off');
    if (e.message === 'no-bt') toast(/iPhone|iPad/.test(navigator.userAgent)
      ? 'Safari has no Bluetooth for websites. Open this page in the free Bluefy browser.'
      : 'This browser has no Web Bluetooth. Use Chrome on Android.', 6000);
    else if (e.name !== 'NotFoundError') toast('Could not connect: ' + e.message, 4000);   // NotFound = picker cancelled
  }
}

async function dropDemoData() {
  let n = 0;
  for (const [k, r] of S.reps) if (r.demo) { S.reps.delete(k); repsChanged(); await DB.del('reps', k); n++; }
  if (n) renderHistory();
}

/* =====================================================================
 *  Rendering
 * ===================================================================== */
const isView = (v) => $('view-' + v).classList.contains('active');

function renderTop() {
  const st = S.linkState, s = S.status;
  const dot = $('connDot');
  dot.className = 'dot' + (st === 'on' ? (S.syncing ? ' busy' : ' on') : st === 'off' ? '' : ' busy');
  $('connText').textContent = { off: 'Not connected', connecting: 'Connecting…', reconnecting: 'Reconnecting…' }[st]
    || (S.syncing ? 'Syncing…' : S.link instanceof DemoLink ? 'Demo tracker' : 'Connected');
  $('battText').textContent = s && st === 'on' ? (s.bat < 0 ? 'USB power' : `🔋 ${s.bat}%`) : '';
  $('flashText').textContent = s && st === 'on' ? `flash ${Math.round((s.fsU / s.fsT) * 100)}% · ${Math.max(0, s.last - s.acked)} unsynced` : '';
}

// All reps of one set, oldest first. Indexed once per task (History calls this for every rep: was O(N^2), ~0.2 s
// per render at 6000 reps on a PC). Like SESC, the index is dropped at the end of the current task, so a rep
// stored or deleted afterwards is always seen. Returns a copy: callers may sort / mutate it.
let SETC = null;
function repsChanged() { SETC = null; SESC = null; }   // call after any S.reps.set / delete / clear
function setReps(boot, set, demo) {
  if (!SETC) {
    SETC = new Map(); queueMicrotask(() => { SETC = null; });
    for (const r of S.reps.values()) {
      const k = r.boot + '|' + r.set + '|' + (r.demo ? 1 : 0);
      let a = SETC.get(k); if (!a) SETC.set(k, (a = []));
      a.push(r);
    }
    for (const a of SETC.values()) a.sort((x, y) => x.id - y.id);
  }
  return (SETC.get(boot + '|' + set + '|' + (demo ? 1 : 0)) || []).slice();
}

function renderTiles() {
  const cs = S.currentSet;
  const reps = cs ? setReps(cs.boot, cs.set, cs.demo) : [];
  const last = reps.at(-1);
  $('tReps').textContent = reps.length;
  $('tMcv').textContent = last ? fmt(last.mcv) : '–';
  $('tRpe').textContent = last ? fmt(repRpe(last), 1) : '–';
  const best = Math.max(0, ...reps.map((r) => r.mcv));
  $('tVl').textContent = last ? Math.round(((best - last.mcv) / best) * 100) + '%' : '–';
  $('tRom').textContent = last ? Math.round(last.rom * 100) : '–';
  $('tPeak').textContent = last ? fmt(last.pv) : '–';
}

function repRow(r, best) {
  const w = best ? Math.max(4, (r.mcv / best) * 100) : 0;
  return `<div class="rep" data-key="${r.key}"><b>${r.n}</b>
    <span class="mono">${fmt(r.mcv)} <small class="muted">m/s</small></span>
    <span><div class="bar" style="width:${w}%"></div></span>
    <span class="mono muted">${Math.round(r.rom * 100)} cm</span>
    <span class="rpe">${fmt(repRpe(r), 1)}</span></div>`;
}

function renderCurSet() {
  const cs = S.currentSet, el = $('curSetList');
  const reps = cs ? setReps(cs.boot, cs.set, cs.demo) : [];
  if (!reps.length) { el.innerHTML = '<p class="muted">Reps show up here as you lift.</p>'; return; }
  const best = Math.max(...reps.map((r) => r.mcv));
  el.innerHTML = `<div class="muted small" style="margin-bottom:4px">${effLift(reps[0])} · ${wt(effLoad(reps[0]))} — tap a rep to replay</div>`
    + reps.slice().reverse().map((r) => repRow(r, best)).join('');
  el.querySelectorAll('.rep').forEach((d) => (d.onclick = () => openPlayer(reps.map((r) => r.key), d.dataset.key)));
}

function renderHistory() {
  const sessions = new Map();
  for (const r of S.reps.values()) {
    const sk = (r.demo ? 'demo-' : '') + r.ses;
    if (!sessions.has(sk)) sessions.set(sk, new Map());
    const sets = sessions.get(sk), k = r.boot + '-' + r.set;
    if (!sets.has(k)) sets.set(k, []);
    sets.get(k).push(r);
  }
  const list = [...sessions.entries()].map(([sk, sets]) => {
    const all = [...sets.values()].flat();
    return { sk, sets, t: Math.max(...all.map((r) => r.ts || 0)), id: Math.max(...all.map((r) => r.id)), demo: all[0].demo };
  }).sort((a, b) => (b.t - a.t) || (b.id - a.id));

  if (!list.length) { $('historyList').innerHTML = '<div class="card muted">No workouts yet. Lift with the tracker on — reps are saved on the tracker even with your phone off, and sync next time you connect.</div>'; return; }
  let html = '';
  for (const s of list) {
    const date = s.t ? new Date(s.t * 1000).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'Time unknown';
    html += `<div class="sess">${date}${s.demo ? ' · demo' : ''}</div>`;
    const sets = [...s.sets.values()].map((reps) => reps.sort((a, b) => a.id - b.id)).sort((a, b) => a[0].id - b[0].id);
    sets.forEach((reps, i) => {
      const best = Math.max(...reps.map((r) => r.mcv)), last = reps.at(-1);
      const vl = Math.round(((best - last.mcv) / best) * 100);
      const rpe = Math.max(...reps.map(repRpe));
      const keys = reps.map((r) => r.key).join(',');
      html += `<div class="setcard"><div class="sethead" data-keys="${keys}">
        <span><b>${effLift(reps[0])}</b> · ${wt(effLoad(reps[0]))} × ${reps.length}</span>
        <span class="muted mono">best ${fmt(best)} · VL ${vl}% · RPE ${fmt(rpe, 1)}</span>
        ${(() => { const y = reps.find((r) => r.actualRpe != null);
          return y ? `<button class="ratebtn done" data-rate="${reps[0].boot}|${reps[0].set}|${reps[0].demo ? 1 : 0}">You: RPE ${y.actualRpe} ✎</button>`
                   : `<button class="ratebtn${isHardSet(reps) ? '' : ' quiet'}" data-rate="${reps[0].boot}|${reps[0].set}|${reps[0].demo ? 1 : 0}">Rate this set</button>`; })()}</div>
        <div class="mini">${reps.map((r) => `<div style="height:${(r.mcv / best) * 100}%"></div>`).join('')}</div>
        <div class="replist" style="${S.openSets.has(reps[0].key) ? '' : 'display:none'}">${reps.map((r) => repRow(r, best)).join('')}</div></div>`;
    });
  }
  $('historyList').innerHTML = html;
  $('historyList').querySelectorAll('.setcard').forEach((card) => {
    const keys = card.querySelector('.sethead').dataset.keys.split(',');
    const listEl = card.querySelector('.replist');
    card.querySelector('.ratebtn').onclick = (e) => {
      e.stopPropagation(); const [bt, st, dm] = e.currentTarget.dataset.rate.split('|');
      rateSet({ boot: +bt, set: +st, demo: dm === '1' });
    };
    card.querySelector('.sethead').onclick = card.querySelector('.mini').onclick = () => {
      const open = listEl.style.display === 'none';
      listEl.style.display = open ? '' : 'none';
      if (open) S.openSets.add(keys[0]); else S.openSets.delete(keys[0]);
    };
    listEl.querySelectorAll('.rep').forEach((d) => (d.onclick = () => openPlayer(keys, d.dataset.key)));
  });
}

function renderLiftSelects() {
  const opts = S.settings.lifts.map((l) => `<option>${l.name}</option>`).join('');
  $('liftSel').innerHTML = opts; $('edLift').innerHTML = opts;
  $('liftSel').value = S.settings.lift;
  const L = liftCfg(S.settings.lift);
  $('loadIn').value = wtIn(L.load); $('e1rmIn').value = wtIn(L.e1rm);
  showConv('loadIn', 'loadConv'); showConv('e1rmIn', 'e1rmConv'); applyUnitUi();
}

function renderLifts() {
  $('liftList').innerHTML = S.settings.lifts.map((L, i) => {
    const logged = [...S.reps.values()].filter((r) => effLift(r) === L.name && r.actualRpe != null && !r.demo).length;
    return `<div class="liftrow" data-i="${i}">
      <div class="lifthead"><b>${esc(L.name)}</b>${L.cal ? '<span class="badge">calibrated</span>' : '<span class="badge off">not calibrated</span>'}</div>
      <div class="muted small">${calLabel(L)} · ${logged} rated set${logged === 1 ? '' : 's'}</div>
      <div class="row">
        <label class="grow">Max (e1RM) ${unit()}<input data-f="e1rm" class="wt" type="number" inputmode="decimal" step="${unit() === 'lb' ? 5 : 2.5}" value="${wtIn(L.e1rm)}" placeholder="—"></label>
        ${['squat', 'bench', 'deadlift'].includes(L.name) ? '<button class="primary" data-a="guided">Calibrate</button>' : ''}
      </div>
      <details class="adv"><summary>Advanced</summary>
        <div class="row">
          <label>MVT m/s<input data-f="mvt" type="number" step="0.01" value="${L.mvt}"></label>
          <label>d m/s/rep<input data-f="d" type="number" step="0.005" value="${L.d}"></label>
          <label>k m/s/%<input data-f="k" type="number" step="0.001" value="${L.k}"></label>
        </div>
        <div class="row gap"><button class="ghost grow" data-a="cal">Recalibrate from my ratings</button>
          <button class="ghost" data-a="reset">Reset</button>${DEFAULT_LIFTS.some((d) => d.name === L.name) ? '' : '<button class="danger" data-a="rm">Remove</button>'}</div>
      </details></div>`;
  }).join('');
  $('liftList').querySelectorAll('.liftrow').forEach((row) => {
    const L = S.settings.lifts[+row.dataset.i];
    row.querySelectorAll('input').forEach((inp) => (inp.onchange = async () => {
      const v = parseFloat(inp.value);
      L[inp.dataset.f] = inp.dataset.f === 'e1rm' ? wtFromInput(inp.value) : isNaN(v) ? 0 : v;
      if (inp.dataset.f !== 'e1rm') { L.cal = false; L.calSrc = undefined; }
      await saveSettings(); sendLift(); renderLifts(); renderLiftSelects();
    }));
    row.querySelectorAll('button').forEach((b) => (b.onclick = async () => {
      if (b.dataset.a === 'guided') { openCal(L.name); UX.cal.phase = L.e1rm > 0 ? 'intro' : 'max'; renderCal(); return; }
      if (b.dataset.a === 'cal') {
        const res = calibrate(L.name, 'auto');
        if (res.ok) toast(`${L.name}: MVT ${res.mvt} m/s, d ${res.d} m/s per rep (from ${res.n} sets)`, 4500);
        else toast(res.bad ? 'Those ratings don\'t fit the bar speeds. Check for a mis-rated set in History.' : 'Rate at least one set first (History → Rate this set).', 4500);
      } else if (b.dataset.a === 'reset') {
        if (!confirm(`Reset ${L.name} to the starting values? Its calibration is removed.`)) return;
        const d = DEFAULT_LIFTS.find((x) => x.name === L.name) || liftDefaults(L.name);
        Object.assign(L, { mvt: d.mvt, d: d.d, k: d.k, cal: false, calSrc: undefined, calAt: undefined });
      } else if (b.dataset.a === 'rm') {
        S.settings.lifts.splice(+row.dataset.i, 1);
        if (S.settings.lift === L.name) S.settings.lift = 'squat';
      }
      await saveSettings(); sendLift(); renderLifts(); renderLiftSelects();
    }));
  });
}

function renderIgnored() {
  const L = S.ignLog || [];
  $('ignList').innerHTML = L.length ? L.map((e) => `<div class="ignrow"><span class="mono muted">${new Date(e.ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}</span>
      <span>${e.why}</span><span class="mono muted">rise ${Math.round(e.rom * 100)} cm · peak ${fmt(e.pv)} m/s · spin ${fmt(e.spin, 1)}</span></div>`).join('')
    : '<p class="muted small">Nothing ignored yet. Movements the tracker decides are not reps show up here, with the reason.</p>';
}

function renderDevice() {
  renderIgnored(); renderFirmware();
  const s = S.status;
  const rows = s && S.linkState === 'on' ? [
    ['Firmware', s.fw], ['Sensor', s.sensor ? `OK${s.srst ? ` (restarted ${s.srst}× since power-on)` : ''}` : 'NOT RESPONDING'], ['Battery', s.bat < 0 ? 'USB / none' : `${s.bat}% (${(s.mv / 1000).toFixed(2)} V)`],
    ['Flash log', `${(s.fsU / 1024).toFixed(0)} / ${(s.fsT / 1024).toFixed(0)} KB`], ['Last rep id', s.last], ['Synced up to', s.acked],
    ['Boot #', s.boot], ['Uptime', `${Math.round(s.up / 60000)} min`], ['Clock set', s.timeOk ? 'yes' : 'no'],
  ] : [['Status', 'not connected']];
  $('devInfo').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
  const reps = [...S.reps.values()];
  $('appInfo').innerHTML = [['Reps stored', reps.filter((r) => !r.demo).length], ['Sessions', new Set(reps.filter((r) => !r.demo).map((r) => r.ses)).size],
    ['Synced up to id', S.settings.cursor || 0], ['Browser', navigator.bluetooth ? 'Bluetooth OK' : 'no Web Bluetooth']]
    .map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
}

/* =====================================================================
 *  Live chart (last 6 s)
 * ===================================================================== */
function sizeCanvas(c) {
  const dpr = window.devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight || +c.getAttribute('height');
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
  const ctx = c.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();

function drawLive() {
  const c = $('liveChart');
  if (isView('live') && c.clientWidth) {
    const { ctx, w, h } = sizeCanvas(c);
    ctx.clearRect(0, 0, w, h);
    const now = performance.now(), span = 6000, mid = h / 2;
    ctx.strokeStyle = css('--line'); ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, mid); ctx.lineTo(w, mid); ctx.stroke();
    ctx.fillStyle = css('--muted'); ctx.font = '12px ' + css('--font');
    ctx.fillText('+1.5 m/s', 4, 12); ctx.fillText('−1.5', 4, h - 4);
    const pts = S.live.filter((p) => now - p.t < span);
    const line = (key, scale, color) => {
      ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.beginPath();
      pts.forEach((p, i) => { const x = w - ((now - p.t) / span) * w, y = mid - (p[key] / scale) * (h / 2 - 6); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
      ctx.stroke();
    };
    line('p', 0.9, css('--pos')); line('v', 1.5, css('--vel'));
  }
  requestAnimationFrame(drawLive);
}

/* =====================================================================
 *  Rep player
 * ===================================================================== */
const P = { keys: [], i: 0, r: null, t: 0, T: 1, playing: false, speed: 1, last: 0 };

function openPlayer(keys, key) {
  P.keys = keys; P.i = Math.max(0, keys.indexOf(key));
  $('player').classList.remove('hidden');
  loadPlayerRep();
}
function loadPlayerRep() {
  const r = S.reps.get(P.keys[P.i]);
  if (!r) { closePlayer(); return; }
  P.r = r; P.T = r.tr.d.at(-1)[0] / 1000 || 1; P.t = 0; P.playing = false;
  P.stick = stickingPoint(r);
  $('plTitle').textContent = `${effLift(r)} · ${wtShort(effLoad(r))} · rep ${r.n}`;
  $('plPrev').disabled = P.i === 0; $('plNext').disabled = P.i === P.keys.length - 1;
  $('edLift').value = effLift(r); $('edLoad').value = wtIn(effLoad(r)); showConv('edLoad', 'edLoadConv'); $('edRpe').value = r.actualRpe != null ? r.actualRpe : '';
  const ld = effLoad(r);
  const stats = [['Load', ld > 0 ? `${wtShort(ld)}<div class="small muted">${num1(kgTo(ld, other()))} ${other()}</div>` : '?'], ['Rep #', r.n], ['Est. RPE', fmt(repRpe(r), 1)], ['Actual RPE', r.actualRpe != null ? r.actualRpe : '–'],
    ['Mean vel.', fmt(r.mcv) + ' m/s'], ['Propulsive', fmt(r.mpv) + ' m/s'], ['Peak vel.', fmt(r.pv) + ' m/s'],
    ['ROM', Math.round(r.rom * 100) + ' cm'], ['Concentric', fmt(r.cd) + ' s'], ['Eccentric', r.ed ? fmt(r.ed) + ' s' : '–']];
  if (P.stick) stats.push(['Sticking pt', fmt(P.stick.v) + ' m/s']);
  $('plStats').innerHTML = stats.map(([k, v]) => `<div class="tile"><div class="lbl">${k}</div><div class="num">${v}</div></div>`).join('');
  updatePlayBtn(); drawPlayer();
}
function closePlayer() { P.playing = false; $('player').classList.add('hidden'); }

// Sticking point: lowest velocity between the first velocity peak and the highest later peak (concentric only)
function stickingPoint(r) {
  const d = r.tr.d, b = r.tr.b || 0;
  let first = -1;
  for (let i = b + 1; i < d.length - 1; i++) if (d[i][2] > 100 && d[i][2] >= d[i - 1][2] && d[i][2] > d[i + 1][2]) { first = i; break; }
  if (first < 0) return null;
  let minI = -1, minV = Infinity, laterMax = -Infinity;
  for (let i = first + 1; i < d.length; i++) {
    if (d[i][2] < minV && laterMax < 0) { minV = d[i][2]; minI = i; }
    if (minI >= 0 && d[i][2] > minV + 30) laterMax = Math.max(laterMax, d[i][2]);
  }
  if (minI < 0 || laterMax < 0 || d[first][2] - minV < 30) return null;   // needs a real dip (>= 3 cm/s) and recovery
  return { i: minI, t: d[minI][0] / 1000, v: minV / 1000 };
}

function sampleAt(d, tSec) {   // linear interpolation of [t,pos,vel,acc] keyframes
  const t = tSec * 1000;
  let i = d.findIndex((k) => k[0] >= t);
  if (i <= 0) return i === 0 ? d[0] : d.at(-1);
  const a = d[i - 1], b = d[i], f = (t - a[0]) / (b[0] - a[0] || 1);
  return a.map((x, j) => x + (b[j] - x) * f);
}

function drawPlayer() {
  const r = P.r; if (!r) return;
  const d = r.tr.d, bIdx = r.tr.b || 0, tb = d[bIdx][0] / 1000;
  const cur = sampleAt(d, P.t);

  // ---- chart: velocity (left axis) + acceleration (right axis) vs time ----
  const { ctx, w, h } = sizeCanvas($('plChart'));
  ctx.clearRect(0, 0, w, h);
  const padL = 34, padR = 34, padT = 10, padB = 20, cw = w - padL - padR, ch = h - padT - padB;
  const vmax = Math.max(0.5, ...d.map((k) => Math.abs(k[2]) / 1000)) * 1.1;
  const amax = Math.max(2, ...d.map((k) => Math.abs(k[3]) / 100)) * 1.1;
  const X = (t) => padL + (t / P.T) * cw, Yv = (v) => padT + ch / 2 - (v / vmax) * (ch / 2), Ya = (a) => padT + ch / 2 - (a / amax) * (ch / 2);
  if (r.ed > 0) { ctx.fillStyle = css('--ecc'); ctx.fillRect(X(0), padT, X(tb) - X(0), ch); }
  ctx.strokeStyle = css('--line'); ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(padL, Yv(0)); ctx.lineTo(w - padR, Yv(0)); ctx.stroke();
  ctx.fillStyle = css('--muted'); ctx.font = '12px ' + css('--font');
  ctx.textAlign = 'right'; ctx.fillText(vmax.toFixed(1), padL - 4, padT + 9); ctx.fillText('m/s', padL - 4, padT + 21); ctx.fillText((-vmax).toFixed(1), padL - 4, h - padB);
  ctx.textAlign = 'left'; ctx.fillText(amax.toFixed(0), w - padR + 4, padT + 9); ctx.fillText('m/s²', w - padR + 4, padT + 21); ctx.fillText((-amax).toFixed(0), w - padR + 4, h - padB);
  ctx.textAlign = 'center';
  for (let s = 0; s <= P.T; s += P.T > 3 ? 1 : 0.5) ctx.fillText(s.toFixed(1) + 's', X(s), h - 4);
  if (r.ed > 0) { ctx.fillStyle = css('--ecc-t'); ctx.fillText('eccentric', X(tb / 2), padT + 12); }
  ctx.fillStyle = css('--muted'); ctx.fillText('concentric', X((tb + P.T) / 2), padT + 12);
  const plot = (j, Y, scale, color) => {
    ctx.strokeStyle = color; ctx.lineWidth = 2; ctx.beginPath();
    d.forEach((k, i) => { const x = X(k[0] / 1000), y = Y(k[j] / scale); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
    ctx.stroke();
  };
  ctx.globalAlpha = 0.85; plot(3, Ya, 100, css('--acc')); ctx.globalAlpha = 1; plot(2, Yv, 1000, css('--vel'));
  if (P.stick) {
    ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(X(P.stick.t), Yv(P.stick.v), 5, 0, 7); ctx.fill();
    ctx.fillText('sticking', X(P.stick.t), Yv(P.stick.v) + 18);
  }
  ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5;                                   // playhead
  ctx.beginPath(); ctx.moveTo(X(P.t), padT); ctx.lineTo(X(P.t), padT + ch); ctx.stroke();
  ctx.fillStyle = css('--vel'); ctx.beginPath(); ctx.arc(X(P.t), Yv(cur[2] / 1000), 4, 0, 7); ctx.fill();

  // ---- gauge: bar height over the rep, with trail and live velocity ----
  const g = sizeCanvas($('plGauge')), gc = g.ctx;
  gc.clearRect(0, 0, g.w, g.h);
  const pmin = Math.min(...d.map((k) => k[1])), pmax = Math.max(...d.map((k) => k[1]));
  const prange = Math.max(100, pmax - pmin), gy = (p) => 26 + (1 - (p - pmin) / prange) * (g.h - 60);
  const cx = g.w / 2;
  gc.strokeStyle = css('--line'); gc.lineWidth = 6; gc.lineCap = 'round';
  gc.beginPath(); gc.moveTo(cx, gy(pmax)); gc.lineTo(cx, gy(pmin)); gc.stroke();
  gc.fillStyle = css('--muted'); gc.font = '12px ' + css('--font'); gc.textAlign = 'center';
  gc.fillText(Math.round(prange / 10) + ' cm', cx, g.h - 8);
  const ecc = P.t < tb;
  gc.fillStyle = ecc ? css('--ecc-t') : css('--vel');
  gc.fillRect(cx - 26, gy(cur[1]) - 7, 52, 14);                                    // the bar
  gc.fillStyle = css('--text'); gc.font = 'bold 15px ' + css('--font');
  gc.fillText(fmt(cur[2] / 1000) , cx, 14);
  $('plTime').textContent = P.t.toFixed(2) + ' s';
  $('plScrub').value = Math.round((P.t / P.T) * 1000);
}

function playerTick(ts) {
  if (P.playing) {
    const dt = (ts - P.last) / 1000;
    P.t += dt * P.speed;
    if (P.t >= P.T) { P.t = P.T; P.playing = false; updatePlayBtn(); }
    drawPlayer();
  }
  P.last = ts;
  requestAnimationFrame(playerTick);
}
function updatePlayBtn() { $('plPlay').textContent = P.playing ? '❚❚' : '▶'; }

/* =====================================================================
 *  Firmware update over Bluetooth (tracker fw 3.4+)
 *  Release: put the .bin + version.json in firmware/ next to this app (README "Releasing firmware").
 * ===================================================================== */
const FW = { latest: null, run: null };
const verNum = (v) => String(v || '0').split(/[^0-9]+/).filter(Boolean).map(Number);
function verNewer(a, b) {                              // is a newer than b?
  const x = verNum(a), y = verNum(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d > 0; }
  return false;
}
async function checkFirmware() {
  try {
    const r = await fetch('firmware/version.json', { cache: 'no-store' });
    if (r.ok) FW.latest = await r.json();
  } catch { /* offline or no release published */ }
  if (isView('device')) renderFirmware();
}
function renderFirmware() {
  const s = S.status, on = S.linkState === 'on' && s && real(), L = FW.latest, run = FW.run;
  let html;
  if (run) html = `<b>${run.label}</b>`;
  else if (!on) html = 'Connect the tracker to check for updates.';
  else if (!s.ota) html = `This tracker runs ${s.fw}, which can't update over Bluetooth yet. Install firmware 3.4 or newer once with a USB cable; after that, updates come through here.`;
  else if (L && verNewer(L.fw, s.fw)) html = `<b>Update available: ${L.fw}</b> (tracker has ${s.fw})${L.notes ? `<div class="small muted" style="margin-top:4px">${L.notes}</div>` : ''}`;
  else html = `Up to date (${s.fw}).`;
  $('fwInfo').innerHTML = html;
  $('fwBar').style.display = run ? '' : 'none';
  if (run) $('fwBarFill').style.width = Math.round((run.pct || 0) * 100) + '%';
  $('btnFwUpdate').style.display = !run && on && s.ota && L && verNewer(L.fw, s.fw) ? '' : 'none';
  $('btnFwUpdate').textContent = L ? `Install ${L.fw}` : 'Install';
  $('btnFwCancel').style.display = run ? '' : 'none';
  $('fwFileRow').style.display = !run && on && s.ota ? '' : 'none';
}
function fwStatus(label, pct) { if (FW.run) { FW.run.label = label; if (pct != null) FW.run.pct = pct; } renderFirmware(); }

function otaMsg(m) {
  const r = FW.run; if (!r) return;
  if (m.s === 'confirm') fwStatus('Tap the button on the tracker to accept (30 s). Its light is blinking orange/white.');
  else if (m.s === 'ready') r.resolveReady && r.resolveReady();
  else if (m.s === 'ack') { r.acked = Math.max(r.acked, m.off); r.lastAck = Date.now(); }
  else if (m.s === 'resend') { r.next = m.off; r.acked = Math.min(r.acked, m.off); r.lastAck = Date.now(); }
  else if (m.s === 'done') r.resolveDone && r.resolveDone();
  else if (m.s === 'err') { r.error = m.why || 'update failed'; r.rejectAll && r.rejectAll(new Error(r.error)); }
}
const waitUntil = (fn, ms) => new Promise((res, rej) => {
  const t0 = Date.now(), iv = setInterval(() => { if (fn()) { clearInterval(iv); res(); } else if (Date.now() - t0 > ms) { clearInterval(iv); rej(new Error('timeout')); } }, 100);
});

async function runFirmwareUpdate(buf, ver) {
  if (FW.run) return;
  if (!(S.link instanceof BleLink) || !S.link.ota || !S.status || !S.status.ota) { toast('Connect a tracker with firmware 3.4 or newer first.'); return; }
  if (!confirm(`Install firmware ${ver} on the tracker?\n\n- Takes about 1-3 minutes. Keep this app open and the phone near the tracker.\n- Your reps are synced first and stay on the tracker.\n- You'll be asked to tap the tracker's button.\n- If anything goes wrong, the current firmware keeps running.`)) return;
  const size = buf.byteLength, CH = 176;               // 176 data + 4 offset bytes: fits every phone's packet size
  const r = FW.run = { label: 'Syncing reps first...', pct: 0, acked: 0, next: 0, lastAck: Date.now() };
  let lock = null;
  try { if (navigator.wakeLock) lock = await navigator.wakeLock.request('screen'); } catch { /* not supported */ }
  const stop = new Promise((_, rej) => { r.rejectAll = rej; });
  stop.catch(() => {});
  try {
    renderFirmware();
    if (S.status.last > S.status.acked) { requestSync(); await Promise.race([waitUntil(() => !S.syncing && S.status.last <= S.status.acked, 30000).catch(() => {}), stop]); }
    fwStatus('Asking the tracker...');
    const ready = new Promise((res) => { r.resolveReady = res; });
    S.link.send({ c: 'ota_begin', size });
    await Promise.race([ready, stop, sleep(40000).then(() => { throw new Error('the tracker did not answer'); })]);
    fwStatus('Sending firmware...', 0);
    const bytes = new Uint8Array(buf), WINDOW = 12 * 1024;
    while (r.acked < size) {
      if (r.error) throw new Error(r.error);
      if (S.linkState !== 'on') throw new Error('tracker disconnected');
      if (r.next < size && r.next - r.acked < WINDOW) {
        const n = Math.min(CH, size - r.next), pkt = new Uint8Array(4 + n);
        new DataView(pkt.buffer).setUint32(0, r.next, true);
        pkt.set(bytes.subarray(r.next, r.next + n), 4);
        await S.link.otaWrite(pkt);
        r.next += n;
      } else {
        await sleep(15);
        if (Date.now() - r.lastAck > 4000) { r.next = r.acked; r.lastAck = Date.now(); }   // nothing heard: resend from the last ack
      }
      const pct = r.acked / size;
      if (pct - (r.shown || 0) > 0.01 || r.acked >= size) { r.shown = pct; fwStatus(`Sending firmware... ${Math.round(pct * 100)}%`, pct); }
    }
    fwStatus('Checking and installing...', 1);
    const done = new Promise((res) => { r.resolveDone = res; });
    S.link.send({ c: 'ota_end' });
    await Promise.race([done, stop, sleep(30000).then(() => { throw new Error('no confirmation from the tracker'); })]);
    FW.run = null;
    toast(`Firmware ${ver} installed. The tracker is restarting and will reconnect.`, 6000);
  } catch (e) {
    if (S.link && S.linkState === 'on' && !r.error) S.link.send({ c: 'ota_abort' });
    FW.run = null;
    toast(`Update stopped: ${e.message}. The tracker kept its current firmware.`, 7000);
  } finally {
    if (lock) lock.release().catch(() => {});
    renderFirmware();
  }
}

/* =====================================================================
 *  Export CSV (for vbt_analyze.py / Excel)
 * ===================================================================== */
function exportCsv() {
  const cols = ['date', 'session', 'set', 'rep', 'lift', 'load_kg', 'load_lb', 'mcv', 'mpv', 'peak', 'rom_m', 'conc_s', 'ecc_s', 'est_rpe', 'actual_rpe', 'vel_loss_pct'];
  const reps = [...S.reps.values()].filter((r) => !r.demo).sort((a, b) => a.id - b.id);
  const best = new Map();
  for (const r of reps) { const k = r.boot + '-' + r.set; best.set(k, Math.max(best.get(k) || 0, r.mcv)); }
  const rows = reps.map((r) => {
    const b = best.get(r.boot + '-' + r.set);
    return [r.ts ? new Date(r.ts * 1000).toISOString() : '', r.ses, r.set, r.n, effLift(r), effLoad(r) ? num1(effLoad(r)) : '', effLoad(r) ? num1(effLoad(r) * LB_PER_KG) : '', r.mcv, r.mpv, r.pv, r.rom, r.cd, r.ed,
      repRpe(r), r.actualRpe != null ? r.actualRpe : '', Math.round(((b - r.mcv) / b) * 100)].join(',');
  });
  const csv = cols.join(',') + '\n' + rows.join('\n') + '\n';
  saveText('bar_tracker.csv', csv).then((ok) => { if (!ok) toast('Could not save the file on this browser', 4000); });
}

/* =====================================================================
 *  Wiring
 * ===================================================================== */
function showView(v) {
  document.querySelectorAll('.view').forEach((el) => el.classList.toggle('active', el.id === 'view-' + v));
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
  if (v === 'history') renderHistory();
  if (v === 'lifts') { renderLifts(); renderManual(); }
  if (v === 'device') renderDevice();
}

// Every tap shows: .pressed is kept on for at least 140 ms (a quick tap is over before :active paints),
// plus a tiny vibration on Android. iOS needs a touch listener before :active works at all.
function pressFeedback() {
  document.addEventListener('touchstart', () => {}, { passive: true });
  document.addEventListener('pointerdown', (e) => {
    const b = e.target.closest('button, .filebtn'); if (!b || b.disabled) return;
    b.classList.add('pressed');
    const t0 = Date.now(), up = () => setTimeout(() => b.classList.remove('pressed'), Math.max(0, 140 - (Date.now() - t0)));
    window.addEventListener('pointerup', up, { once: true }); window.addEventListener('pointercancel', up, { once: true });
    if (navigator.vibrate && navigator.userActivation && navigator.userActivation.hasBeenActive) try { navigator.vibrate(8); } catch { /* not allowed */ }
  }, { passive: true });
}

function wire() {
  pressFeedback();
  document.querySelectorAll('#tabs button').forEach((b) => (b.onclick = () => showView(b.dataset.view)));
  $('btnConnect').onclick = () => connect(false);
  $('btnDemo').onclick = () => connect(true);
  $('btnDisconnect').onclick = () => { audio(); if (S.link) S.link.disconnect(); S.link = null; };
  $('btnFxTest').onclick = () => { audio(); bootFx(true, true); setTimeout(() => bootFx(false, true), 2300); };
  $('appVer').textContent = APP_VERSION;
  $('boot').onclick = () => { clearTimeout(FX.timer); $('boot').style.display = 'none'; };
  $('bootFxToggle').checked = fxOn();
  $('bootFxToggle').onchange = async () => { S.settings.bootFx = $('bootFxToggle').checked; await saveSettings(); if (S.settings.bootFx) { audio(); bootSound(true); } };
  $('liftSel').onchange = async () => { S.settings.lift = $('liftSel').value; await saveSettings(); renderLiftSelects(); sendLift(); };
  $('loadIn').onchange = $('e1rmIn').onchange = async () => {
    const L = liftCfg(S.settings.lift);
    L.load = wtFromInput($('loadIn').value); L.e1rm = wtFromInput($('e1rmIn').value);
    showConv('loadIn', 'loadConv'); showConv('e1rmIn', 'e1rmConv');
    await saveSettings(); sendLift();
  };
  $('loadIn').oninput = () => showConv('loadIn', 'loadConv');
  $('e1rmIn').oninput = () => showConv('e1rmIn', 'e1rmConv');
  $('edLoad').oninput = () => showConv('edLoad', 'edLoadConv');
  document.querySelectorAll('.seg button').forEach((b) => (b.onclick = async () => {
    S.settings.unit = b.dataset.unit;
    renderLiftSelects(); renderCurSet(); if (isView('history')) renderHistory(); if (isView('lifts')) renderLifts();
    await saveSettings();
  }));
  $('btnNewSet').onclick = () => { if (S.link) { S.link.send({ c: 'newset' }); S.currentSet = null; renderCurSet(); renderTiles(); toast('New set'); } };
  $('btnUndo').onclick = () => S.link && S.link.send({ c: 'undo' });
  $('btnSyncNow').onclick = $('btnDevSync').onclick = () => (S.linkState === 'on' ? requestSync() : toast('Connect the tracker first'));
  $('btnExport').onclick = exportCsv;
  $('btnClearSynced').onclick = () => S.link && S.link.send({ c: 'clear', all: 0 });
  $('btnClearAll').onclick = () => {
    const s = S.status, unsynced = s ? Math.max(0, s.last - s.acked) : 0;
    if (S.link && confirm(`Erase the tracker's whole log?${unsynced ? `\n${unsynced} reps are NOT synced and will be lost.` : ''}`)) S.link.send({ c: 'clear', all: 1 });
  };
  $('btnSleep').onclick = () => S.link && S.link.send({ c: 'sleep' });
  $('btnFwUpdate').onclick = async () => {
    const L = FW.latest;
    if (!L) return;
    try {
      const r = await fetch('firmware/' + (L.bin || 'barbell_tracker.ino.bin'), { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      await runFirmwareUpdate(await r.arrayBuffer(), L.fw);
    } catch (e) { toast('Could not download the firmware: ' + e.message, 5000); }
  };
  $('btnFwCancel').onclick = () => {
    if (!FW.run) return;
    if (S.link && S.linkState === 'on') S.link.send({ c: 'ota_abort' });
    FW.run.error = 'cancelled'; FW.run.rejectAll(new Error('cancelled'));
  };
  $('fwFile').onchange = async () => {
    const f = $('fwFile').files[0]; $('fwFile').value = '';
    if (f) await runFirmwareUpdate(await f.arrayBuffer(), f.name);
  };
  $('impFile').onchange = async () => {
    const f = $('impFile').files[0]; $('impFile').value = '';
    if (!f) return;
    try { await importRows(await readLogFile(f)); } catch (e) { toast('Could not read the file: ' + e.message, 5000); }
  };
  $('btnImpPaste').onclick = () => { const { rows, delim } = splitCsv($('impPaste').value); importRows(parseLog(rows, delim)); };
  $('impUnit').onchange = () => { if (IMP.rows) importRows(IMP.rows); };
  $('btnImpApply').onclick = applyImport;
  $('btnImpTemplate').onclick = templateCsv;
  $('btnManAdd').onclick = () => {
    S.manualLog = S.manualLog || [];
    S.manualLog.push(newManualRow(S.manualLog.at(-1)));
    saveManual(); renderManual();
    const last = $('manRows').querySelector('.manrow:last-child input[data-f=w]'); if (last) last.focus();
  };
  $('btnManUse').onclick = () => {
    const rows = manualToRows();
    if (!rows.length) { toast('Fill in weight, reps and RPE for at least one set', 3500); return; }
    importRows(rows);
    $('impResult').scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  $('btnManClear').onclick = () => { if (!(S.manualLog || []).length || confirm('Clear all hand-entered sets?')) { S.manualLog = []; saveManual(); renderManual(); } };
  $('btnClearIgn').onclick = async () => { S.ignLog = []; await DB.put('kv', { k: 'ignlog', v: [] }); renderIgnored(); };
  $('btnWipeApp').onclick = async () => {
    if (!confirm('Delete every workout stored on this phone? (The tracker\'s own log is not touched.)')) return;
    await DB.clear('reps'); S.reps.clear(); repsChanged(); S.settings.cursor = 0; await saveSettings(); renderHistory(); renderDevice(); renderCurSet();
  };
  $('btnSetup').onclick = startWizard;
  $('wizBack').onclick = () => wizAction('back');
  $('wizClose').onclick = () => { if (confirm('Leave setup? You can restart it from the Tracker tab.')) finishWizard(); };
  $('calClose').onclick = () => { closeSheet('cal'); UX.cal = null; renderLifts(); };
  $('btnCalGuided').onclick = () => openCal();
  $('rateSkip').onclick = () => { closeSheet('rate'); UX.rateSet = null; nextRate(false); };
  $('rateSkipAll').onclick = () => { closeSheet('rate'); UX.rateSet = null; UX.rateQueue = []; nextRate(false); };
  $('rateMinus').onclick = () => stepRateLoad(-1); $('ratePlus').onclick = () => stepRateLoad(1);
  $('askRpeToggle').onchange = async () => { S.settings.askRpe = $('askRpeToggle').checked; await saveSettings(); };
  $('btnBackup').onclick = backupNow;
  $('restoreFile').onchange = async () => { const f = $('restoreFile').files[0]; $('restoreFile').value = ''; if (f) await restoreFrom(f); };
  $('loadMinus').onclick = $('loadPlus').onclick = async (e) => {
    const step = unit() === 'lb' ? 5 : 2.5, x = parseFloat($('loadIn').value) || 0;
    $('loadIn').value = num1(Math.max(0, x + (e.currentTarget.id === 'loadPlus' ? step : -step)));
    $('loadIn').onchange();
  };
  $('btnAddLift').onclick = async () => {
    const name = $('newLiftName').value.trim().toLowerCase().replace(/[^a-z0-9 _-]/g, '').slice(0, 22);
    if (!name || S.settings.lifts.some((l) => l.name === name)) return;
    S.settings.lifts.push({ name, ...liftDefaults(name) });
    $('newLiftName').value = ''; await saveSettings(); renderLifts(); renderLiftSelects();
  };

  // player
  $('plClose').onclick = closePlayer;
  $('plPrev').onclick = () => { if (P.i > 0) { P.i--; loadPlayerRep(); } };
  $('plNext').onclick = () => { if (P.i < P.keys.length - 1) { P.i++; loadPlayerRep(); } };
  $('plPlay').onclick = () => { if (P.t >= P.T) P.t = 0; P.playing = !P.playing; updatePlayBtn(); };
  $('plScrub').oninput = () => { P.playing = false; updatePlayBtn(); P.t = ($('plScrub').value / 1000) * P.T; drawPlayer(); };
  document.querySelectorAll('.speed').forEach((b) => (b.onclick = () => {
    P.speed = +b.dataset.s; document.querySelectorAll('.speed').forEach((x) => x.classList.toggle('active', x === b));
  }));
  $('edRpe').innerHTML = '<option value="">–</option>' + [5, 5.5, 6, 6.5, 7, 7.5, 8, 8.5, 9, 9.5, 10].map((v) => `<option>${v}</option>`).join('');
  $('edSave').onclick = async () => {
    const r = P.r, lift = $('edLift').value, load = wtFromInput($('edLoad').value);
    const targets = $('edWholeSet').checked ? setReps(r.boot, r.set, r.demo) : [r];
    for (const x of targets) {
      x.liftEdit = lift !== x.lift ? lift : undefined;
      x.loadEdit = load > 0 && Math.abs(load - x.load) > 0.01 ? load : undefined;
      await DB.put('reps', x);
    }
    r.actualRpe = $('edRpe').value === '' ? undefined : parseFloat($('edRpe').value);
    await DB.put('reps', r);
    toast('Saved'); loadPlayerRep(); renderCurSet(); if (isView('history')) renderHistory();
  };
  $('edDelete').onclick = async () => {
    if (!confirm('Delete this rep from the phone?')) return;
    S.reps.delete(P.r.key); repsChanged(); await DB.del('reps', P.r.key);
    P.keys.splice(P.i, 1); P.i = Math.min(P.i, P.keys.length - 1);
    renderCurSet(); renderHistory(); renderTiles();
    if (P.keys.length) loadPlayerRep(); else closePlayer();
  };
  window.addEventListener('resize', () => { if (!$('player').classList.contains('hidden')) drawPlayer(); });
}

/* =====================================================================
 *  Easy mode (app 3.14): first-run setup, guided calibration, "rate that set", backup.
 *  Everything here sits on top of the model above: it only fills in e1RM, load and actual RPEs,
 *  then calls calibrate(). Nothing in the tracker firmware changes.
 * ===================================================================== */
const RATE_AFTER_MS = 12000;                     // no rep for this long = the set is over -> ask
const UX = { rateTimer: null, rateSet: null, cal: null, wizStep: 0 };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const liftTitle = (n) => n.charAt(0).toUpperCase() + n.slice(1);
function wtRound(kg) {                            // to the nearest loadable step: 2.5 kg / 5 lb
  const u = unit(), step = u === 'lb' ? 5 : 2.5;
  return toKg(Math.round(kgTo(kg, u) / step) * step, u);
}
const RPE_HINT = { 10: 'max', 9.5: 'maybe 1', 9: '1 left', 8.5: '1–2 left', 8: '2 left', 7.5: '2–3 left', 7: '3 left', 6.5: '3–4 left', 6: '4+ left' };
let chipBusy = false;
function pickChip(b, fn) {                         // light the chosen RPE, then act (a double tap counts once)
  if (chipBusy) return; chipBusy = true;
  b.parentElement.querySelectorAll('.chip').forEach((x) => x.classList.toggle('picked', x === b));
  setTimeout(async () => { try { await fn(); } finally { chipBusy = false; } }, 180);
}
function rpeChips(cls) {
  return `<div class="chips ${cls}">${[10, 9.5, 9, 8.5, 8, 7.5, 7, 6.5, 6].map((v) =>
    `<button class="chip" data-rpe="${v}"><b>${v}</b><small>${RPE_HINT[v]}</small></button>`).join('')}</div>`;
}
function calLabel(L) {
  if (!L.cal) return 'Not calibrated yet';
  const src = { guided: 'guided workout', auto: 'your set ratings', tracker: 'your set ratings', log: 'training log', logvel: 'training log' }[L.calSrc] || 'your data';
  return `Calibrated from ${src}${L.calAt ? ' · ' + new Date(L.calAt).toLocaleDateString([], { month: 'short', day: 'numeric' }) : ''}`;
}

/* ---------------- sheets ---------------- */
function openSheet(id) { $(id).classList.remove('hidden'); }
function closeSheet(id) { $(id).classList.add('hidden'); }

/* ---------------- first-run setup ---------------- */
const WIZ = ['welcome', 'units', 'maxes', 'mount', 'connect', 'calibrate', 'done'];
function startWizard() { UX.wizStep = 0; openSheet('wiz'); renderWizard(); }
async function finishWizard() {
  S.settings.onboarded = true; await saveSettings();
  closeSheet('wiz'); showView('live');
}
function renderWizard() {
  const step = WIZ[UX.wizStep], el = $('wizBody');
  $('wizDots').innerHTML = WIZ.map((_, i) => `<i class="${i === UX.wizStep ? 'on' : i < UX.wizStep ? 'done' : ''}"></i>`).join('');
  $('wizBack').style.visibility = UX.wizStep > 0 && step !== 'done' ? '' : 'hidden';
  const next = (label = 'Next', cls = 'primary') => `<button class="${cls} big wide" data-w="next">${label}</button>`;
  const connected = S.linkState === 'on';
  if (step === 'welcome') el.innerHTML = `
    <h2>Bar Tracker</h2>
    <p class="lead">Measures how fast the bar moves on every rep and turns it into an RPE, so you know how hard each set really was.</p>
    <p class="muted">Setup takes about 2 minutes.</p>${next("Let's go")}`;
  else if (step === 'units') el.innerHTML = `
    <h2>Weights in…</h2>
    <div class="bigchoice">${['kg', 'lb'].map((u) => `<button data-unit2="${u}" class="${unit() === u ? 'sel' : ''}">${u}</button>`).join('')}</div>
    <p class="muted small">You can change this later on the Live screen.</p>${next()}`;
  else if (step === 'maxes') el.innerHTML = `
    <h2>Your current maxes</h2>
    <p class="muted">The heaviest single you could do <b>today</b>. A good guess is fine. Leave blank if you don't know.</p>
    ${['squat', 'bench', 'deadlift'].map((n) => { const L = liftCfg(n); return `
      <label class="maxrow"><span>${liftTitle(n)}</span><input type="number" inputmode="decimal" data-max="${n}" value="${wtIn(L.e1rm)}" placeholder="—"><em>${unit()}</em></label>`; }).join('')}
    ${next()}`;
  else if (step === 'mount') el.innerHTML = `
    <h2>Charge & strap it on</h2>
    <ol class="steps">
      <li><b>Charge</b> with any USB-C cable. Full in about an hour.</li>
      <li><b>Strap it to the bar shaft</b>, 5–8 cm inside the inner collar, between collar and hand. Pull the strap tight: it must not slip around the bar. Any angle works.</li>
      <li><b>Never on the sleeve</b> (the part the plates go on): it spins and looks like a rolling bar.</li>
      <li><b>Tap the button</b> to wake it. A <b class="blue">slow blue glow</b> means it's on and recording.</li>
    </ol>${next()}`;
  else if (step === 'connect') el.innerHTML = `
    <h2>Connect</h2>
    ${connected ? `<p class="okmsg">✓ Connected${S.status ? ` · battery ${S.status.bat < 0 ? 'USB' : S.status.bat + '%'}` : ''}</p>${next()}`
    : navigator.bluetooth ? `<p class="muted">Tracker on (blue glow) and next to the phone. Tap Connect, then pick <b>BarTracker</b> from the list.</p>
      <button class="primary big wide" data-w="connect">${S.linkState === 'connecting' ? 'Connecting…' : 'Connect tracker'}</button>
      <p class="muted small">Not in the list? Tap the tracker's button and try again. On Android, allow "Nearby devices" if asked.</p>`
    : `<p class="warn">${/iPhone|iPad/.test(navigator.userAgent) ? 'Safari can\'t talk to Bluetooth devices. Install the free <b>Bluefy</b> browser and open this page there.' : 'This browser has no Bluetooth for websites. Open this page in <b>Chrome</b>.'}</p>`}
    ${connected ? '' : '<button class="ghost wide" data-w="next">Skip for now</button>'}`;
  else if (step === 'calibrate') el.innerHTML = `
    <h2>Teach it your numbers</h2>
    <p class="muted">Everyone's bar speed near failure is different. Calibrating makes the RPE about twice as accurate.</p>
    <button class="choice" data-w="guided"><b>Guided calibration workout</b><span>Recommended. 4 sets on your next squat, bench or deadlift day, about 10 minutes per lift. Do it one lift at a time.</span></button>
    <button class="choice" data-w="import"><b>Import my training log</b><span>Have a spreadsheet with weight, reps and RPE? Get started from that.</span></button>
    <button class="choice" data-w="next"><b>Later</b><span>Just train. After each hard set the app asks for your RPE and calibrates itself.</span></button>`;
  else if (step === 'done') el.innerHTML = `
    <h2>You're set</h2>
    <ol class="steps">
      <li><b>Before each set</b>: pick the lift and set the weight on the Live screen.</li>
      <li><b>Between sets</b>: tap the tracker's button (purple flash) or just rest 2+ minutes.</li>
      <li><b>After a hard set</b>: tap the RPE of your last rep when the app asks. That's how it keeps learning you.</li>
      <li>Phone in your bag? No problem: the tracker records on its own and syncs when you open the app.</li>
      <li><b>Hold the button 3 s</b> to switch it off. It also sleeps by itself after 20 min.</li>
    </ol>${next('Start training')}`;
  el.querySelectorAll('[data-w]').forEach((b) => (b.onclick = () => wizAction(b.dataset.w)));
  el.querySelectorAll('[data-unit2]').forEach((b) => (b.onclick = async () => {
    S.settings.unit = b.dataset.unit2; await saveSettings(); renderLiftSelects(); renderWizard();
  }));
  el.querySelectorAll('[data-max]').forEach((inp) => (inp.onchange = async () => {
    liftCfg(inp.dataset.max).e1rm = wtFromInput(inp.value); await saveSettings(); renderLiftSelects(); sendLift();
  }));
}
async function wizAction(a) {
  if (a === 'next') {
    if (WIZ[UX.wizStep] === 'done') { await finishWizard(); return; }
    UX.wizStep = Math.min(WIZ.length - 1, UX.wizStep + 1);
  } else if (a === 'back') UX.wizStep = Math.max(0, UX.wizStep - 1);
  else if (a === 'connect') { await connect(false); }
  else if (a === 'guided') { await finishWizard(); openCal(); return; }
  else if (a === 'import') { await finishWizard(); showView('lifts'); $('impBox').open = true; $('impBox').scrollIntoView({ behavior: 'smooth' }); return; }
  renderWizard();
}
function uxLinkState() {                          // connection changed: refresh whatever guide is open
  if (!$('wiz').classList.contains('hidden')) renderWizard();
  if (UX.cal && !$('cal').classList.contains('hidden')) renderCal();
}

/* ---------------- guided calibration ---------------- */
// Light -> heavy, each set rated. Spreads the RPEs from ~6 to ~9, which is what the fit needs.
const CAL_SETS = [{ p: 0.70, reps: 5 }, { p: 0.80, reps: 3 }, { p: 0.875, reps: 2 }, { p: 0.925, reps: 1, extra: true }];
function openCal(lift) { UX.cal = { lift: lift || null, i: 0, phase: 'pick', results: [] }; openSheet('cal'); renderCal(); }
function calReps() {                              // reps of the set started for the current step
  const c = UX.cal; if (!c || c.afterId == null) return [];
  const reps = [...S.reps.values()].filter((r) => r.id > c.afterId && effLift(r) === c.lift && !!r.demo === !!c.demo && r.boot === c.boot)
    .sort((a, b) => a.id - b.id);
  if (!reps.length) return [];
  return reps.filter((r) => r.set === reps[0].set);
}
function renderCal() {
  const c = UX.cal, el = $('calBody'); if (!c) return;
  const connected = S.linkState === 'on';
  if (c.phase === 'pick') {
    el.innerHTML = `<h2>Guided calibration</h2>
      <p class="muted">Pick the lift you're training today. You'll do 3–4 sets, light to heavy, and rate each one.</p>
      ${['squat', 'bench', 'deadlift'].map((n) => { const L = liftCfg(n); return `<button class="choice" data-lift="${n}"><b>${liftTitle(n)}</b><span>${calLabel(L)}</span></button>`; }).join('')}`;
    el.querySelectorAll('[data-lift]').forEach((b) => (b.onclick = () => { c.lift = b.dataset.lift; c.phase = liftCfg(c.lift).e1rm > 0 ? 'intro' : 'max'; renderCal(); }));
  } else if (c.phase === 'max') {
    el.innerHTML = `<h2>${liftTitle(c.lift)} max</h2>
      <p class="muted">Your best single today, roughly. The sets are worked out from it.</p>
      <label class="maxrow"><span>${liftTitle(c.lift)}</span><input id="calMax" type="number" inputmode="decimal" placeholder="—"><em>${unit()}</em></label>
      <button class="primary big wide" id="calMaxOk">Next</button>`;
    $('calMaxOk').onclick = async () => {
      const kg = wtFromInput($('calMax').value); if (!(kg > 0)) { toast('Enter a weight'); return; }
      liftCfg(c.lift).e1rm = kg; await saveSettings(); c.phase = 'intro'; renderCal();
    };
  } else if (c.phase === 'intro') {
    const E = liftCfg(c.lift).e1rm;
    el.innerHTML = `<h2>${liftTitle(c.lift)}: the plan</h2>
      <p class="muted">Warm up as usual first (the tracker can stay on, warm-ups are ignored here).</p>
      <ol class="plan">${CAL_SETS.map((s) => `<li><b>${wtShort(wtRound(E * s.p))} × ${s.reps}</b>${s.extra ? ' <span class="muted">(only if the last one felt OK)</span>' : ''}</li>`).join('')}</ol>
      <p class="muted small">No max-out needed: hard-but-clean sets (RPE 6–9) calibrate just as well. Every rep: controlled down, <b>as fast as you can up</b>. Stop at the given reps even if it feels easy. Rest 2–3 min between sets.</p>
      ${connected ? '<button class="primary big wide" id="calGo">Start set 1</button>' : '<button class="primary big wide" id="calConn">Connect tracker first</button>'}`;
    if ($('calGo')) $('calGo').onclick = () => calStartSet();
    if ($('calConn')) $('calConn').onclick = async () => { await connect(false); renderCal(); };
  } else if (c.phase === 'lift') {
    const s = CAL_SETS[c.i], reps = calReps(), load = wtRound(liftCfg(c.lift).e1rm * s.p);
    el.innerHTML = `<div class="stepno">Set ${c.i + 1}${s.extra ? '' : ' of 3'}</div>
      <div class="bigload">${wtShort(load)}</div><div class="bigreps">× ${s.reps} rep${s.reps > 1 ? 's' : ''}</div>
      <div class="counter"><b>${reps.length}</b><span>rep${reps.length === 1 ? '' : 's'} counted</span></div>
      ${connected ? '' : '<p class="warn">Tracker not connected: reps still record on it and appear when it reconnects.</p>'}
      <button class="primary big wide" id="calDone" ${reps.length ? '' : 'disabled'}>Done – rate this set</button>
      <p class="muted small">Missed rep? Doesn't matter, finish the set and tap Done.</p>
      <button class="ghost wide" id="calQuit">Stop calibration</button>`;
    $('calDone').onclick = () => { c.phase = 'rate'; renderCal(); };
    $('calQuit').onclick = () => calFinish();
  } else if (c.phase === 'rate') {
    const s = CAL_SETS[c.i], reps = calReps();
    el.innerHTML = `<div class="stepno">Set ${c.i + 1}</div>
      <h2>RPE of the last rep?</h2>
      <p class="muted">${wtShort(wtRound(liftCfg(c.lift).e1rm * s.p))} × ${reps.length}</p>${rpeChips('calchips')}`;
    el.querySelectorAll('.chip').forEach((b) => (b.onclick = () => pickChip(b, async () => {
      const last = calReps().at(-1); if (!last) return;
      last.actualRpe = +b.dataset.rpe; await DB.put('reps', last);
      c.results.push({ load: wtRound(liftCfg(c.lift).e1rm * s.p), reps: calReps().length, rpe: last.actualRpe, mcv: last.mcv });
      if (S.link && S.linkState === 'on') S.link.send({ c: 'newset' });
      const nextI = c.i + 1;
      if (nextI < CAL_SETS.length && !(CAL_SETS[nextI].extra && last.actualRpe >= 9.5)) { c.i = nextI; c.phase = 'rest'; renderCal(); }
      else calFinish();
    })));
  } else if (c.phase === 'rest') {
    const s = CAL_SETS[c.i];
    el.innerHTML = `<h2>Rest 2–3 min</h2>
      <p class="muted">Next: <b>${wtShort(wtRound(liftCfg(c.lift).e1rm * s.p))} × ${s.reps}</b>${s.extra ? '<br>Optional heavy single. Skip it if the last set was hard.' : ''}</p>
      <button class="primary big wide" id="calGo">Start set ${c.i + 1}</button>
      ${s.extra ? '<button class="ghost wide" id="calSkip">Skip, finish now</button>' : ''}`;
    $('calGo').onclick = () => calStartSet();
    if ($('calSkip')) $('calSkip').onclick = () => calFinish();
  } else if (c.phase === 'result') {
    el.innerHTML = c.resultHtml;
    el.querySelectorAll('[data-c]').forEach((b) => (b.onclick = () => {
      const a = b.dataset.c;
      if (a === 'close') { closeSheet('cal'); UX.cal = null; renderLifts(); }
      else if (a === 'another') { c.i = CAL_SETS.length - 1; c.phase = 'rest'; renderCal(); }
      else if (a === 'backup') backupNow();
      else if (a === 'next') openCal();
    }));
  }
}
async function calStartSet() {
  const c = UX.cal, s = CAL_SETS[c.i], L = liftCfg(c.lift);
  S.settings.lift = c.lift; L.load = wtRound(L.e1rm * s.p);
  await saveSettings(); renderLiftSelects(); sendLift();
  if (S.link && S.linkState === 'on') S.link.send({ c: 'newset' });
  c.afterId = Math.max(0, ...[...S.reps.values()].filter((r) => !!r.demo === (S.link instanceof DemoLink)).map((r) => r.id));
  c.demo = S.link instanceof DemoLink; c.boot = S.status ? S.status.boot : undefined;
  if (c.boot === undefined) { const any = [...S.reps.values()].at(-1); c.boot = any ? any.boot : 0; }
  c.phase = 'lift'; renderCal();
}
async function calFinish() {
  const c = UX.cal, res = c.results.length >= 1 ? calibrate(c.lift, 'guided') : { ok: false, n: 0 };
  if (res.ok) { await saveSettings(); sendLift(); }
  const tbl = c.results.length ? `<table class="restbl"><tr><th>Set</th><th>Speed</th><th>RPE</th></tr>${c.results.map((r) =>
    `<tr><td>${wtShort(r.load)} × ${r.reps}</td><td>${fmt(r.mcv)} m/s</td><td>${r.rpe}</td></tr>`).join('')}</table>` : '';
  c.resultHtml = res.ok
    ? `<h2>✓ ${liftTitle(c.lift)} calibrated</h2>${tbl}
       <p>Your last-rep speed at failure: <b>${res.mvt} m/s</b>. Each rep you keep in reserve adds about <b>${res.d.toFixed(3)} m/s</b>.</p>
       <p class="muted small">RPE estimates for ${c.lift} now use your numbers, on the phone and on the tracker. They keep improving as you rate sets.</p>
       <button class="primary big wide" data-c="backup">Save a backup</button>
       <button class="ghost wide" data-c="next">Calibrate another lift</button>
       <button class="ghost wide" data-c="close">Done</button>`
    : `<h2>Almost there</h2>${tbl}
       <p>${res.bad ? 'Those ratings don\'t fit the bar speeds (one set was probably off, e.g. a missed or extra rep).'
                   : 'Rate at least one set to calibrate.'}</p>
       <p class="muted small">One more heavier set usually fixes it, or skip it: the app keeps learning from the sets you rate while training.</p>
       <button class="primary big wide" data-c="another">Do one more set</button>
       <button class="ghost wide" data-c="close">Finish for now</button>`;
  c.phase = 'result'; renderCal();
}

/* ---------------- "rate that set" (automatic calibration) ---------------- */
function uxOnRep(m, isNew) {
  if (!isNew || S.syncing) return;
  if (UX.cal && (UX.cal.phase === 'lift')) { renderCal(); return; }
  if (!$('rate').classList.contains('hidden')) closeSheet('rate');      // still lifting: not over yet
  clearTimeout(UX.rateTimer);
  if (S.settings.askRpe === false || UX.cal) return;
  const key = { boot: m.boot, set: m.set, demo: !!m.demo, at: Date.now() };
  UX.rateTimer = setTimeout(() => maybeAskRate(key), RATE_AFTER_MS);
  UX.pendingRate = key;
}
const setKeyOf = (r) => ({ boot: r.boot, set: r.set, demo: !!r.demo });
function isHardSet(reps) {                        // warm-ups (< 60 % of the max) are never asked
  const last = reps.at(-1), L = liftCfg(effLift(last)), load = effLoad(last);
  return (L.e1rm > 0 && load > 0) ? load >= 0.6 * L.e1rm : repRpe(last) >= 6.5;
}
const isRated = (reps) => reps.some((r) => r.actualRpe != null);
function maybeAskRate(key) {                       // live: the set just ended
  if (!key || UX.cal || S.settings.askRpe === false) return;
  if (document.hidden) return;                    // asked when the app comes back (visibilitychange)
  if (Date.now() - key.at > 10 * 60000) return;   // too long ago to remember
  const reps = setReps(key.boot, key.set, key.demo); if (!reps.length || isRated(reps) || !isHardSet(reps)) return;
  UX.pendingRate = null; UX.rateQueue = [];
  showRate(key, 'live');
  if (navigator.vibrate) navigator.vibrate(40);
}
// Sets the phone never saw live (recorded offline, then synced): rate them one after another.
function unratedSince(afterId) {
  const sets = new Map();
  for (const r of S.reps.values()) {
    if (r.demo || r.id <= afterId) continue;
    const k = r.boot + '-' + r.set; if (!sets.has(k)) sets.set(k, r);
  }
  return [...sets.values()].map(setKeyOf).filter((k) => { const reps = setReps(k.boot, k.set, k.demo); return reps.length && !isRated(reps) && isHardSet(reps); })
    .sort((x, y) => setReps(x.boot, x.set, x.demo)[0].id - setReps(y.boot, y.set, y.demo)[0].id).slice(-12);   // newest 12 at most
}
function offerSyncedRatings(afterId) {
  if (S.settings.askRpe === false || UX.cal || FW.run || !$('wiz').classList.contains('hidden') || !$('rate').classList.contains('hidden')) return false;
  const q = unratedSince(afterId); if (!q.length) return false;
  UX.rateQueue = q.slice(1); UX.rateTotal = q.length;
  showRate(q[0], 'review');
  return true;
}
function rateSet(key) { UX.rateQueue = []; UX.rateTotal = 1; showRate(key, 'review'); }   // from History
function showRate(key, mode) {
  const reps = setReps(key.boot, key.set, key.demo); if (!reps.length) return;
  const last = reps.at(-1);
  UX.rateSet = key; UX.rateMode = mode;
  const when = mode === 'review' && last.ts ? ' · ' + new Date(last.ts * 1000).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : '';
  $('rateTitle').textContent = `${liftTitle(effLift(last))} · ${reps.length} rep${reps.length > 1 ? 's' : ''}${when}`;
  const done = (UX.rateTotal || 1) - (UX.rateQueue || []).length;
  $('rateCount').textContent = mode === 'review' && UX.rateTotal > 1 ? `Synced set ${done} of ${UX.rateTotal}` : '';
  $('rateSkipAll').style.display = (UX.rateQueue || []).length ? '' : 'none';
  $('rateLoad').value = wtIn(effLoad(last)); $('rateUnit').textContent = unit();
  $('rateChips').innerHTML = rpeChips('ratechips');
  const cur = reps.find((r) => r.actualRpe != null);
  if (cur) { const b = $('rateChips').querySelector(`.chip[data-rpe="${cur.actualRpe}"]`); if (b) b.classList.add('sel'); }
  $('rateChips').querySelectorAll('.chip').forEach((b) => (b.onclick = () => pickChip(b, () => submitRate(+b.dataset.rpe))));
  openSheet('rate');
}
function nextRate(changed) {
  const q = UX.rateQueue || [];
  if (q.length) { showRate(q.shift(), 'review'); return; }
  UX.rateTotal = 0;
  if (changed) { const t = UX.lastCalMsg; UX.lastCalMsg = ''; if (t) toast(t, 3500); }
}
function stepRateLoad(dir) {
  const step = unit() === 'lb' ? 5 : 2.5, x = parseFloat($('rateLoad').value) || 0;
  $('rateLoad').value = num1(Math.max(0, x + dir * step));
}
async function submitRate(rpe) {
  const key = UX.rateSet, mode = UX.rateMode; closeSheet('rate'); if (!key) return;
  const reps = setReps(key.boot, key.set, key.demo); if (!reps.length) return;
  const last = reps.at(-1), kg = wtFromInput($('rateLoad').value);
  if (kg > 0 && Math.abs(kg - effLoad(last)) > 0.01) {               // weight was wrong in the app: fix the set ...
    for (const r of reps) { r.loadEdit = Math.abs(kg - r.load) > 0.01 ? kg : undefined; await DB.put('reps', r); }
    const L = liftCfg(effLift(last));
    if (mode === 'live' && S.settings.lift === L.name) { L.load = kg; renderLiftSelects(); sendLift(); }   // ... and the next one
  }
  for (const r of reps) if (r !== last && r.actualRpe != null) { r.actualRpe = undefined; await DB.put('reps', r); }   // one rating per set
  last.actualRpe = rpe; await DB.put('reps', last);
  if (mode === 'live' && S.link && S.linkState === 'on' && S.currentSet && S.currentSet.set === key.set) S.link.send({ c: 'newset' });   // close the set
  UX.rateSet = null;
  const lift = effLift(last), L = liftCfg(lift), before = L.cal;
  const res = calibrate(lift, 'auto');
  if (res.ok) { await saveSettings(); sendLift(); }
  UX.lastCalMsg = res.ok ? (before ? `Saved. ${liftTitle(lift)} calibration updated (${res.n} set${res.n > 1 ? 's' : ''}).` : `Saved. ${liftTitle(lift)} is now calibrated to you! Each rated set sharpens it.`)
    : 'Saved.';
  renderCurSet(); renderTiles(); if (isView('history')) renderHistory(); if (isView('lifts')) renderLifts();
  nextRate(true);
}

/* ---------------- backup / restore ---------------- */
async function backupNow() {
  const data = { app: 'bartracker', v: 1, created: new Date().toISOString(), appVersion: APP_VERSION,
    settings: S.settings, reps: [...S.reps.values()].filter((r) => !r.demo), manualLog: S.manualLog || [], ignLog: S.ignLog || [] };
  const name = `bartracker-backup-${new Date().toISOString().slice(0, 10)}.json`;
  const ok = await saveText(name, JSON.stringify(data), 'application/json');
  if (ok) { S.settings.lastBackup = Date.now(); await saveSettings(); renderBackup(); toast('Backup saved. Keep it somewhere safe (Drive, email to yourself).', 4500); }
  else toast('Could not save the file on this browser', 4000);
}
async function restoreFrom(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch { toast('That file isn\'t a Bar Tracker backup', 4000); return; }
  if (!data || data.app !== 'bartracker' || !data.settings || !Array.isArray(data.reps)) { toast('That file isn\'t a Bar Tracker backup', 4000); return; }
  const lifts = (data.settings.lifts || []).filter((l) => l.cal).map((l) => l.name);
  if (!confirm(`Restore this backup from ${new Date(data.created).toLocaleDateString()}?\n\n- ${data.reps.length} reps (added to what's here)\n- Lift settings${lifts.length ? ' + calibration (' + lifts.join(', ') + ')' : ''} (replace the current ones)`)) return;
  S.settings = { ...S.settings, ...data.settings, onboarded: true };
  for (const d of DEFAULT_LIFTS) if (!S.settings.lifts.some((l) => l.name === d.name)) S.settings.lifts.push({ ...d });
  for (const x of data.reps) { const r = cleanRep(x); if (!r || !x.key) continue; r.key = repKey(r); S.reps.set(r.key, r); repsChanged(); await DB.put('reps', r); }
  S.manualLog = data.manualLog || S.manualLog; await saveManual();
  await saveSettings(); sendLift();
  renderLiftSelects(); renderLifts(); renderHistory(); renderCurSet(); renderTiles(); renderBackup(); applyUnitUi();
  toast(`Restored ${data.reps.length} reps and your lift settings`, 4000);
}
function renderBackup() {
  const t = S.settings.lastBackup, cal = S.settings.lifts.filter((l) => l.cal).length;
  const days = t ? Math.floor((Date.now() - t) / 864e5) : null;
  $('backupInfo').innerHTML = t ? `Last backup: ${days === 0 ? 'today' : days === 1 ? 'yesterday' : days + ' days ago'}`
    : cal ? '<span class="warnc">No backup yet. Your calibration only lives on this phone.</span>' : 'No backup yet.';
}

async function init() {
  await DB.open();
  const st = await DB.get('kv', 'settings');
  if (st && st.v) S.settings = { ...S.settings, ...st.v };
  for (const d of DEFAULT_LIFTS) if (!S.settings.lifts.some((l) => l.name === d.name)) S.settings.lifts.push({ ...d });
  for (const x of await DB.all('reps')) { const r = cleanRep(x); if (r && x.key) { r.key = x.key; S.reps.set(r.key, r); } } repsChanged();
  const ig = await DB.get('kv', 'ignlog'); S.ignLog = (ig && ig.v) || [];
  const ml = await DB.get('kv', 'manuallog'); S.manualLog = (ml && ml.v) || [];
  wire(); renderLiftSelects(); renderTop(); renderTiles();
  if (!navigator.bluetooth) $('btHelp').innerHTML = /iPhone|iPad/.test(navigator.userAgent)
    ? 'iPhone: Safari can\'t use Bluetooth from a web page. Open this page in the free <b>Bluefy</b> browser.'
    : 'This browser has no Web Bluetooth — use <b>Chrome</b> on Android.';
  requestAnimationFrame(drawLive); requestAnimationFrame(playerTick);
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
  if (new URLSearchParams(location.search).has('demo')) connect(true);
  // back from the camera / another app: catch up on anything recorded meanwhile
  checkFirmware();
  window.addEventListener('beforeunload', (e) => { if (FW.run) { e.preventDefault(); e.returnValue = ''; } });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (real()) requestSync();
    if (UX.pendingRate) setTimeout(() => maybeAskRate(UX.pendingRate), 1500);   // set finished while you were away
  });
  renderBackup(); $('askRpeToggle').checked = S.settings.askRpe !== false;
  const params = new URLSearchParams(location.search);
  if (!S.settings.onboarded && S.reps.size === 0 && !params.has('demo')) startWizard();
  else if (!S.settings.onboarded) { S.settings.onboarded = true; saveSettings(); }   // existing user: no wizard
}
init();
