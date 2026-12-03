import { safeSetItem } from "./storageGuard.js";
import { kvGet, kvSet } from "./kvStore.js";
// discoveryLog.js — passive research instrumentation, fully separate from live trading.
//
// Captures three things the existing lifecycle log doesn't, to answer the open questions:
//   1. GRADUATION events + the post-graduation price PATH (does a graduated token
//      continue, mean-revert, or bleed out?) — the post-grad edge investigation.
//   2. A CREATOR LEDGER keyed by wallet: graduation rate AND post-grad dump rate, so we
//      can build both a "reliable graduator" and a "known dumper" view.
//   3. TIME structure: UTC hour, day-of-week, and session tag on every event, so any
//      slice (hour / weekday / session) can be measured against clean outcomes.
//
// Everything writes to its OWN localStorage keys and its OWN CSV export. Nothing here is
// read by the trading path — it's measurement only, safe to run continuously.

const GRAD_KEY = "discovery_graduations_v1";
const CREATOR_KEY = "discovery_creators_v1";
const MAX_GRAD = 20000;

function loadGrad() { return kvGet(GRAD_KEY, null) || {}; }
function saveGrad(d) { kvSet(GRAD_KEY, d); }
function loadCreators() { return kvGet(CREATOR_KEY, null) || {}; }
function saveCreators(d) { kvSet(CREATOR_KEY, d); }

// ── time tagging ───────────────────────────────────────────────────────────
export function timeTags(ts = Date.now()) {
  const d = new Date(ts);
  const hour = d.getUTCHours();
  const dow = d.getUTCDay(); // 0=Sun
  // rough trading sessions by UTC hour (memecoin flow skews US/EU)
  const session =
    hour >= 0 && hour < 7  ? "asia"       :
    hour >= 7 && hour < 13 ? "eu"         :
    hour >= 13 && hour < 21 ? "us"        : "late";
  const weekend = dow === 0 || dow === 6;
  return { utcHour: hour, dow, session, weekend };
}

// ── graduation events + post-grad path ──────────────────────────────────────
// Called when a tracked token graduates. Seeds the record; the path is filled in
// by recordGradSnapshot at fixed offsets.
export function recordGraduation(mint, symbol, info = {}) {
  if (!mint) return;
  const db = loadGrad();
  if (db[mint]) return; // first graduation only
  const now = Date.now();
  db[mint] = {
    mint, symbol: symbol || "?",
    gradAt: now,
    ...timeTags(now),
    creator: info.creator || "",
    venue: info.venue || "",                // pump-amm / raydium / unknown
    launchToGradSec: info.launchToGradSec ?? "",
    priceAtGrad: info.priceAtGrad ?? "",
    mcapAtGrad: info.mcapAtGrad ?? "",
    // launch-feature snapshot carried over, so grad predictors can be mined
    f_devSol: info.f_devSol ?? "", f_priorGrads: info.f_priorGrads ?? "",
    f_priorCount: info.f_priorCount ?? "", f_buyRatio: info.f_buyRatio ?? "",
    peakBeforeGrad: info.peakBeforeGrad ?? "",
    // instant = migrated within 30s of first sight: created straight onto an AMM or a
    // bot launching onto PumpSwap, NOT a bonding-curve graduation (50 of 70 on 11-09).
    // Filter on grad_kind=curve for any graduation analysis.
    grad_kind: (typeof info.launchToGradSec === "number" && info.launchToGradSec >= 30) ? "curve" : "instant",
    priceAtGrad_src: info.priceAtGrad ? "grad" : "",
    path: {},                               // offsetLabel -> {price,volH1,bp,liq}
  };
  // prune oldest if over cap
  const keys = Object.keys(db);
  if (keys.length > MAX_GRAD) {
    keys.sort((a, b) => (db[a].gradAt || 0) - (db[b].gradAt || 0));
    for (let i = 0; i < keys.length - MAX_GRAD; i++) delete db[keys[i]];
  }
  saveGrad(db);
}

// One post-grad snapshot at a fixed offset (e.g. "t+5m").
export function recordGradSnapshot(mint, label, snap) {
  const db = loadGrad();
  if (!db[mint]) return;
  if (db[mint].path[label] != null) return; // first value at each offset
  db[mint].path[label] = {
    price: snap.price ?? "", volH1: snap.volH1 ?? "", bp: snap.bp ?? "",
    liq: snap.liq ?? "", pcFromGrad: snap.pcFromGrad ?? "",
  };
  saveGrad(db);
}

// ── creator ledger ───────────────────────────────────────────────────────────
// Tallies per-wallet outcomes. dumpedPostGrad = graduated then fell hard within window.
export function recordCreatorEvent(creator, kind) {
  if (!creator) return;
  const db = loadCreators();
  const c = db[creator] || { creator, seen: 0, sustained: 0, graduated: 0, dumpedPostGrad: 0, survivedPostGrad: 0 };
  if (kind === "seen") c.seen++;
  else if (kind === "sustained") c.sustained++;
  else if (kind === "graduated") c.graduated++;
  else if (kind === "dumped") c.dumpedPostGrad++;
  else if (kind === "survived") c.survivedPostGrad++;
  db[creator] = c;
  saveCreators(db);
}

export function setGradPriceFallback(mint, price, label) {
  const db = loadGrad();
  if (!db[mint] || db[mint].priceAtGrad) return;
  db[mint].priceAtGrad = price;
  db[mint].priceAtGrad_src = label || "first_sample";
  saveGrad(db);
}

export function getGraduations() { return Object.values(loadGrad()); }

// Graduations that still need post-grad samples. The in-memory tracking queue is lost
// on every reload, so any graduation recorded before a refresh was never sampled again —
// which is why only 7.7% of rows had a post-grad path. Rebuilt from the persisted store
// on mount so tracking survives restarts.
export function getPendingGradTracking(maxAgeMs = 3_900_000) {
  const now = Date.now();
  return getGraduations().filter(g => {
    if (!g.gradAt || now - g.gradAt > maxAgeMs) return false;
    const done = Object.keys(g.path || {}).length;
    return done < 5;                       // 5 offsets: t+1/5/15/30/60m
  }).map(g => ({ mint: g.mint, symbol: g.symbol, creator: g.creator || "",
                 gradAt: g.gradAt, done: { ...(g.path || {}) } }));
}
export function getCreators() { return Object.values(loadCreators()); }

// ── TRAJECTORY: multi-point snapshots after the ready/sustained point ────────
// Every existing f_* feature is ONE snapshot taken ~3 min after launch, so we can't
// tell a token that's accelerating from one that's stalling. (And because these tokens
// are 2-9 min old, DexScreener's "5m" and "1h" windows return the SAME number — 99% of
// rows identical — so no acceleration signal exists in the current capture.)
// This records price/volume/buy-pressure at ready, +1m, +3m, +5m so the SHAPE of the
// move becomes a feature. Passive: never read by the trading path.
const TRAJ_KEY = "discovery_trajectory_v1";
const MAX_TRAJ = 20000;
function loadTraj() { return kvGet(TRAJ_KEY, null) || {}; }
function saveTraj(d) { kvSet(TRAJ_KEY, d); }

export function recordTrajectoryStart(mint, symbol, info = {}) {
  if (!mint) return;
  const db = loadTraj();
  if (db[mint]) return;
  const now = Date.now();
  db[mint] = {
    mint, symbol: symbol || "?", readyAt: now, ...timeTags(now),
    creator: info.creator || "",
    priceAtReady: info.price ?? "", volAtReady: info.vol ?? "",
    bpAtReady: info.bp ?? "", liqAtReady: info.liq ?? "",
    score: info.score ?? "", pcAtReady: info.pc ?? "",
    path: {},
  };
  const keys = Object.keys(db);
  if (keys.length > MAX_TRAJ) {
    keys.sort((a, b) => (db[a].readyAt || 0) - (db[b].readyAt || 0));
    for (let i = 0; i < keys.length - MAX_TRAJ; i++) delete db[keys[i]];
  }
  saveTraj(db);
}

export function recordTrajectorySnapshot(mint, label, snap) {
  const db = loadTraj();
  if (!db[mint] || db[mint].path[label] != null) return;
  const p0 = db[mint].priceAtReady;
  const v0 = db[mint].volAtReady;
  // FRESHNESS (research 2026-09-26b, retraction 1): 88 of 155 t+5m rows had volMult
  // exactly 1.0 and pc exactly 0 — the feed returned the READY snapshot unchanged, and
  // those were written as "no change". That manufactured a +0.37 correlation that was
  // really "did the feed return fresh data at all". An unchanged price AND volume is
  // now written as blank, flagged fresh=0, with trades5m kept so a genuinely dead token
  // (trades5m = 0) can still be told apart from a stale cache. age_s records when the
  // sample actually landed — the tracker polls stalest-first and can be late.
  const unchanged = snap.price === p0 && snap.vol === v0;
  db[mint].path[label] = {
    pc: (!unchanged && p0 > 0 && snap.price > 0) ? +(((snap.price - p0) / p0) * 100).toFixed(2) : "",
    volMult: (!unchanged && v0 > 0 && snap.vol > 0) ? +(snap.vol / v0).toFixed(2) : "",
    bp: unchanged ? "" : (snap.bp ?? ""),
    fresh: unchanged ? 0 : 1,
    trades5m: snap.trades5m ?? "",
    age_s: Math.round((Date.now() - db[mint].readyAt) / 1000),
  };
  saveTraj(db);
}

export function getTrajectories() { return Object.values(loadTraj()); }

export function downloadTrajectoryCSV() {
  const offs = ["t+1m", "t+3m", "t+5m"];
  const rows = getTrajectories().map(g => {
    const flat = { ...g }; delete flat.path;
    flat.readyAtISO = new Date(g.readyAt).toISOString();
    for (const o of offs) {
      const p = g.path?.[o] || {};
      flat[`${o}_pc`] = p.pc ?? "";
      flat[`${o}_volMult`] = p.volMult ?? "";
      flat[`${o}_bp`] = p.bp ?? "";
      flat[`${o}_fresh`] = p.fresh ?? "";
      flat[`${o}_trades5m`] = p.trades5m ?? "";
      flat[`${o}_age_s`] = p.age_s ?? "";
    }
    return flat;
  });
  const base = ["mint", "symbol", "readyAtISO", "utcHour", "dow", "session", "weekend",
    "creator", "score", "priceAtReady", "volAtReady", "bpAtReady", "liqAtReady", "pcAtReady"];
  const pathCols = offs.flatMap(o => [`${o}_pc`, `${o}_volMult`, `${o}_bp`,
    `${o}_fresh`, `${o}_trades5m`, `${o}_age_s`]);
  download(`discovery-trajectory-${new Date().toISOString().slice(0, 10)}.csv`,
    csv(rows, [...base, ...pathCols]));
}

// ── CSV exports ──────────────────────────────────────────────────────────────
function csv(rows, cols) {
  const head = cols.join(",");
  const body = rows.map(r => cols.map(c => {
    const v = r[c] == null ? "" : String(r[c]);
    return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  }).join(",")).join("\n");
  return head + "\n" + body;
}
function download(name, text) {
  try {
    const blob = new Blob([text], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch {}
}

// One row per token: the 5-s on-chain curve path from "sustained" to +15 min (longer if
// a position was held). Lists are ";"-separated, aligned by index:
//   t_s       seconds since the watch started
//   price_rel price ÷ first sampled price (the start price is in start_price_sol_raw)
//   real_sol  real SOL reserves on the curve
// Join to the lifecycle export on mint for gate decisions and outcomes. Paths with
// max_gap_s > 10 had sampling gaps (throttled tab) and should be censored.
export async function downloadCurvePathsCSV() {
  const { pathGetAll } = await import("./kvStore.js");
  const recs = await pathGetAll();
  const rows = recs.map(r => {
    const p0 = r.path[0]?.[1] || 0;
    return {
      mint: r.mint, symbol: r.symbol, source: r.source,
      start_iso: new Date(r.startAt).toISOString(),
      graduated_iso: r.graduatedAt ? new Date(r.graduatedAt).toISOString() : "",
      n: r.path.length, max_gap_s: r.maxGapS ?? "",
      start_price_sol_raw: p0,
      t_s: r.path.map(x => x[0]).join(";"),
      price_rel: r.path.map(x => (p0 ? +(x[1] / p0).toFixed(5) : "")).join(";"),
      real_sol: r.path.map(x => x[2]).join(";"),
    };
  });
  download(`discovery-curvepaths-${new Date().toISOString().slice(0, 10)}.csv`,
    csv(rows, ["mint", "symbol", "source", "start_iso", "graduated_iso", "n", "max_gap_s",
      "start_price_sol_raw", "t_s", "price_rel", "real_sol"]));
}

export function downloadGraduationsCSV() {
  const offsets = ["t+1m", "t+5m", "t+15m", "t+30m", "t+60m"];
  const rows = getGraduations().map(g => {
    const flat = { ...g };
    delete flat.path;
    flat.gradAtISO = new Date(g.gradAt).toISOString();
    for (const off of offsets) {
      const p = g.path?.[off] || {};
      flat[`${off}_pcFromGrad`] = p.pcFromGrad ?? "";
      flat[`${off}_bp`] = p.bp ?? "";
      flat[`${off}_volH1`] = p.volH1 ?? "";
    }
    return flat;
  });
  const base = ["mint", "symbol", "gradAtISO", "utcHour", "dow", "session", "weekend",
    "creator", "venue", "grad_kind", "launchToGradSec", "priceAtGrad", "priceAtGrad_src", "mcapAtGrad", "peakBeforeGrad",
    "f_devSol", "f_priorGrads", "f_priorCount", "f_buyRatio"];
  const pathCols = offsets.flatMap(o => [`${o}_pcFromGrad`, `${o}_bp`, `${o}_volH1`]);
  download(`discovery-graduations-${new Date().toISOString().slice(0, 10)}.csv`, csv(rows, [...base, ...pathCols]));
}

export function downloadCreatorsCSV() {
  const rows = getCreators().map(c => ({
    ...c,
    // denominator = launches SEEN (was sustained, which gave rates above 1)
    gradRate: c.seen ? (c.graduated / c.seen).toFixed(3) : "",
    dumpRate: c.graduated ? (c.dumpedPostGrad / c.graduated).toFixed(3) : "",
  }));
  download(`discovery-creators-${new Date().toISOString().slice(0, 10)}.csv`,
    csv(rows, ["creator", "seen", "sustained", "graduated", "dumpedPostGrad", "survivedPostGrad", "gradRate", "dumpRate"]));
}
