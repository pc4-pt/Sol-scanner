// ── HOLDER / DUMP WATCH (capture only — never gates a trade) ───────────────────────
// 2026-11-20. 7 of 47 paper trades were single-block dumps: the curve went from about
// its peak to −82…−90% between two polls. No exit, feed or curve, can catch that, so the
// only defence is predicting it at ENTRY. This module captures, for every token that
// reaches "sustained" (passed and rejected alike) and every open position:
//
//   at the start (one-off): dev's current holding vs supply, how much of the dev's initial
//     buy is already sold, top-1/5/10 holder share excluding the bonding curve's own
//     account, and whether the dev's account is among the top holders;
//   every 5s: the on-chain curve price and the dev's token balance, from ONE batched
//     getMultipleAccounts call for all tracked tokens. From that: first dev sell (time and
//     share sold), the largest single-step price drop and when, whether the dev sold in the
//     same step as that drop, the curve peak/min from start, and graduation.
//
// The curve outcome for REJECTED tokens is also the clean, curve-priced reject cohort the
// research chat proposed (Q1, 09-26) — no feed prints in it.
//
// Cost: two RPC calls per new token (mint account + largest holders, ~250 tokens/day) and
// one batched call every 5s. A private RPC endpoint is still recommended.
//
// Every timestamp is absolute (ISO) so analysis can line events up with t_bought/t_sold.

import { PublicKey } from "@solana/web3.js";
import { pathPut } from "./kvStore.js";

const PUMP_PROGRAM   = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
const ATA_PROGRAM    = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const TOKEN_2022     = new PublicKey("TokenzQdBNbLqP5VEhdkAS5EPFLC1PHnBqCXEpPxuEb");

const WINDOW_MS   = 15 * 60 * 1000;   // same horizon as the peak tracker
const MAX_TRACKED = 60;               // hard ceiling on concurrent watches
const DUMP_STEP_PCT = -50;            // one 5s step at or below this = dump

const tracked = new Map();            // mint -> state
const held = new Set();               // mints with an open position: watch until released

const iso = (t) => (t ? new Date(t).toISOString() : "");
const u64 = (dv, off) => Number(dv.getBigUint64(off, true));

// ── public API ────────────────────────────────────────────────────────────────────
export function watchToken({ mint, symbol, creator, devInitialTokens, source }) {
  if (!mint || !creator || tracked.has(mint)) return;
  if (tracked.size >= MAX_TRACKED) return;
  tracked.set(mint, {
    mint, symbol: symbol || "?", creator, source: source || "sustained",
    devInitialTokens: Number(devInitialTokens) || 0,
    startAt: Date.now(), untilAt: Date.now() + WINDOW_MS,
    init: false, initFailed: 0,
    samples: 0, lastSampleAt: null, maxGapS: 0,
    startPrice: null, prevPrice: null, peakPct: null, minPct: null,
    maxStepDrop: null, maxStepDropAt: null, dumpWithDevSell: 0,
    devStartRaw: null, devPrevRaw: null, devMinRaw: null,
    devFirstSellAt: null, devFirstSellFrac: null,
    graduatedAt: null,
    // Compact curve path for exit-rule replay (research 2026-12-03, K2):
    // [seconds since start, price SOL/raw unit (6 s.f.), real SOL reserves (3 dp)]
    path: [],
  });
}
// Positions: keep watching for as long as the position is open.
export function holdToken(mint, info) { if (!mint) return; held.add(mint); if (info) watchToken(info); }
export function releaseToken(mint) { held.delete(mint); }
export function holderWatchCount() { return tracked.size; }

// ── one-off snapshot ─────────────────────────────────────────────────────────────
async function initToken(connection, st, logMilestone) {
  const mintPk = new PublicKey(st.mint);
  const mintInfo = await connection.getAccountInfo(mintPk);
  if (!mintInfo?.data || mintInfo.data.length < 45) throw new Error("mint unreadable");
  const program = mintInfo.owner;
  const md = mintInfo.data;
  const mdv = new DataView(md.buffer, md.byteOffset, md.byteLength);
  st.supplyRaw = u64(mdv, 36);
  st.decimals = md[44];
  const [curve] = PublicKey.findProgramAddressSync(
    [new TextEncoder().encode("bonding-curve"), mintPk.toBuffer()], PUMP_PROGRAM);
  const creatorPk = new PublicKey(st.creator);
  const ata = (owner) => PublicKey.findProgramAddressSync(
    [owner.toBuffer(), program.toBuffer(), mintPk.toBuffer()], ATA_PROGRAM)[0];
  st.curvePda = curve;
  st.curveAta = ata(curve).toBase58();
  st.devAta = ata(creatorPk);
  st.tokenProgram = program.equals(TOKEN_2022) ? "token-2022" : "spl";

  // Top holders, excluding the bonding curve's own token account (it holds the unsold
  // supply and would otherwise be "top holder" on every token).
  let top = [];
  try {
    const r = await connection.getTokenLargestAccounts(mintPk);
    top = (r?.value || []).filter(a => a.address.toBase58() !== st.curveAta);
  } catch { /* some RPCs restrict this call — leave holder shares blank */ }
  const pct = (raw) => (st.supplyRaw > 0 ? (Number(raw) / st.supplyRaw) * 100 : null);
  const sumTop = (n) => top.slice(0, n).reduce((a, x) => a + Number(x.amount), 0);
  const devRank = top.findIndex(a => a.address.toBase58() === st.devAta.toBase58());
  const scale = 10 ** (st.decimals || 6);
  const initPct = st.devInitialTokens > 0 && st.supplyRaw > 0
    ? ((st.devInitialTokens * scale) / st.supplyRaw) * 100 : null;

  st.init = true;
  logMilestone(st.mint, st.symbol, "holder_init", {
    h_source: st.source,
    h_token_program: st.tokenProgram,
    h_init_at: iso(Date.now()),
    h_top1_pct: top.length ? +pct(sumTop(1)).toFixed(2) : "",
    h_top5_pct: top.length ? +pct(sumTop(5)).toFixed(2) : "",
    h_top10_pct: top.length ? +pct(sumTop(10)).toFixed(2) : "",
    h_holders_seen: top.length,               // getTokenLargestAccounts returns at most 20
    h_dev_rank: devRank >= 0 ? devRank + 1 : "",
    h_dev_initial_pct: initPct != null ? +initPct.toFixed(2) : "",
  });
}

// ── 5-second sweep ──────────────────────────────────────────────────────────────
export async function holderSweep({ connection, logMilestone }) {
  if (!tracked.size || !connection) return;
  const now = Date.now();

  // finish expired watches
  for (const [mint, st] of tracked) {
    if (now > st.untilAt && !held.has(mint)) { finish(st, logMilestone); tracked.delete(mint); }
  }

  // one-off snapshots (at most 3 per sweep to stay gentle on the RPC)
  let inits = 0;
  for (const st of tracked.values()) {
    if (st.init || inits >= 3 || st.initFailed >= 3) continue;
    inits++;
    try { await initToken(connection, st, logMilestone); }
    catch { st.initFailed++; }
  }

  // batched state read: [curve, devAta] per initialised token, ≤100 accounts per call
  const ready = [...tracked.values()].filter(s => s.init);
  for (let i = 0; i < ready.length; i += 50) {
    const chunk = ready.slice(i, i + 50);
    const keys = chunk.flatMap(s => [s.curvePda, s.devAta]);
    let infos;
    try { infos = await connection.getMultipleAccountsInfo(keys); } catch { continue; }
    chunk.forEach((st, j) => sample(st, infos[2 * j], infos[2 * j + 1], now));
  }
}

function sample(st, curveInfo, devInfo, now) {
  // curve price
  let price = null;
  if (curveInfo?.data && curveInfo.data.length >= 49) {
    const b = curveInfo.data;
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const vTok = u64(dv, 8), vSol = u64(dv, 16), realSol = u64(dv, 32) / 1e9;
    const complete = b[48] === 1;
    if (complete && !st.graduatedAt) st.graduatedAt = now;
    if (!complete && vTok > 0) {
      price = vSol / vTok;
      if (st.path.length < 400) {
        st.path.push([Math.round((now - st.startAt) / 1000), +price.toPrecision(6), +realSol.toFixed(3)]);
      }
    }
  }
  // dev balance: a missing account means it was closed — i.e. holding zero
  let devRaw = 0;
  if (devInfo?.data && devInfo.data.length >= 72) {
    const d = devInfo.data;
    devRaw = u64(new DataView(d.buffer, d.byteOffset, d.byteLength), 64);
  }

  if (st.lastSampleAt) st.maxGapS = Math.max(st.maxGapS, (now - st.lastSampleAt) / 1000);
  st.lastSampleAt = now; st.samples++;

  let devSoldThisStep = false;
  if (st.devStartRaw == null) st.devStartRaw = devRaw;
  else if (st.devPrevRaw != null && devRaw < st.devPrevRaw * 0.999) {
    devSoldThisStep = true;
    if (!st.devFirstSellAt) {
      st.devFirstSellAt = now;
      st.devFirstSellFrac = st.devPrevRaw > 0 ? 1 - devRaw / st.devPrevRaw : 1;
    }
  }
  st.devPrevRaw = devRaw;
  st.devMinRaw = st.devMinRaw == null ? devRaw : Math.min(st.devMinRaw, devRaw);

  if (price != null) {
    if (st.startPrice == null) st.startPrice = price;
    const pct = ((price - st.startPrice) / st.startPrice) * 100;
    st.peakPct = st.peakPct == null ? pct : Math.max(st.peakPct, pct);
    st.minPct = st.minPct == null ? pct : Math.min(st.minPct, pct);
    if (st.prevPrice != null) {
      const step = ((price - st.prevPrice) / st.prevPrice) * 100;
      if (st.maxStepDrop == null || step < st.maxStepDrop) {
        st.maxStepDrop = step; st.maxStepDropAt = now;
        st.dumpWithDevSell = devSoldThisStep ? 1 : 0;
      }
    }
    st.prevPrice = price;
  }
}

function finish(st, logMilestone) {
  if (st.path.length) {
    pathPut(st.mint, { mint: st.mint, symbol: st.symbol, source: st.source,
      startAt: st.startAt, graduatedAt: st.graduatedAt, maxGapS: Math.round(st.maxGapS),
      path: st.path });
  }
  const scale = 10 ** (st.decimals || 6);
  const supplyPct = (raw) => (st.supplyRaw > 0 && raw != null ? (raw / st.supplyRaw) * 100 : null);
  const devSoldFrac = st.devStartRaw > 0 && st.devMinRaw != null ? 1 - st.devMinRaw / st.devStartRaw : null;
  const initSoldFrac = st.devInitialTokens > 0 && st.devStartRaw != null
    ? Math.max(0, 1 - st.devStartRaw / (st.devInitialTokens * scale)) : null;
  const f = (v, d = 2) => (v == null ? "" : +v.toFixed(d));
  logMilestone(st.mint, st.symbol, "holder_done", {
    h_start_at: iso(st.startAt), h_end_at: iso(Date.now()),
    h_samples: st.samples, h_max_gap_s: Math.round(st.maxGapS),
    h_dev_pct_start: f(supplyPct(st.devStartRaw)),          // dev's share of supply when watch began
    h_dev_sold_before_start: f(initSoldFrac, 3),             // share of the initial buy already sold
    h_dev_first_sell_at: iso(st.devFirstSellAt),
    h_dev_first_sell_s: st.devFirstSellAt ? Math.round((st.devFirstSellAt - st.startAt) / 1000) : "",
    h_dev_first_sell_frac: f(st.devFirstSellFrac, 3),
    h_dev_sold_frac: f(devSoldFrac, 3),                      // share of start holding sold in window
    h_curve_peak_pct: f(st.peakPct), h_curve_min_pct: f(st.minPct),
    h_max_step_drop_pct: f(st.maxStepDrop),
    h_max_step_drop_at: iso(st.maxStepDropAt),
    h_dump: st.maxStepDrop != null && st.maxStepDrop <= DUMP_STEP_PCT ? 1 : 0,
    h_dump_with_dev_sell: st.dumpWithDevSell,
    h_graduated_at: iso(st.graduatedAt),
  });
}
