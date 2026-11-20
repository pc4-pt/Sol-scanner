import { safeSetItem } from "./storageGuard.js";
import { kvGet, kvSet } from "./kvStore.js";
// lifecycleLog.js — timestamps every milestone in a token's lifecycle so the buy
// window can be MEASURED, not eyeballed. Persists to localStorage; exports to CSV.
//
// Milestones (first occurrence each, per mint):
//   eligible  — first passed survival + activity checks
//   sustained — first reached sustained momentum (the actionable window opens)
//   queued    — added to queue (data.source = "manual" | "auto")
//   bought    — buy executed (data.entryPrice)
//   fading    — momentum first rolled over (the window closes)
//   collapsed — price/liquidity died
//   sold      — position closed (data.exitPrice, pnlPct, peakPnlPct, reason)
//
// The gaps between these are the whole point:
//   window   = fading − sustained   (how long the opportunity stayed open)
//   decision = queued − sustained   (how long you took to decide)
//   reaction = bought − queued      (execution speed — is manual fast enough?)
//   inTime   = bought < fading?     (did you get in before it rolled over)
//   hold     = sold − bought

const KEY = "solscanner_lifecycle";
let cache = null;

function load() {
  if (cache) return cache;
  cache = kvGet(KEY, null) || {};
  return cache;
}
function save() { kvSet(KEY, cache); }

const MAX_TOKENS = 20000;   // IndexedDB-backed since 2026-11-10 (was 3,000 under the 5 MB localStorage cap)

// A row is worth keeping if it reached sustained, was queued/traded, or has a paper
// result. Rows that only ever hit "eligible" are noise — ~1,900/day of them — and are
// what we evict first. Previously the cap deleted the OLDEST key on EVERY write
// (including repeat writes for existing tokens), so the constant eligible-poll traffic
// destroyed sustained/paper rows within hours: a day's tracking collapsed to 5 rows.
function isValuable(row) {
  const e = row?.events || {}, d = row?.data || {};
  // buy_failed rows MUST be protected: they are the record of trades we wanted but
  // couldn't fill, and pruning them would silently restore the survivorship bias this
  // capture exists to remove.
  return !!(e.sustained || e.queued || e.bought || e.sold || e.buy_failed
            || d.buy_failed || d.peakPct != null || d.f_captured);
}

function prune(db) {
  const keys = Object.keys(db);
  let over = keys.length - MAX_TOKENS;
  if (over <= 0) return;
  // 1) drop disposable rows, oldest first
  for (const k of keys) {
    if (over <= 0) break;
    if (!isValuable(db[k])) { delete db[k]; over--; }
  }
  // 2) only if still over, drop oldest valuable rows
  if (over > 0) {
    for (const k of Object.keys(db)) {
      if (over <= 0) break;
      delete db[k]; over--;
    }
  }
}

export function logMilestone(mint, symbol, milestone, data = {}) {
  if (!mint) return;
  const db = load();
  const isNew = !db[mint];
  if (isNew) db[mint] = { mint, symbol: symbol || "?", events: {}, prices: {}, data: {} };
  if (!db[mint].prices) db[mint].prices = {};
  if (symbol && db[mint].symbol === "?") db[mint].symbol = symbol;
  // "fading" is only meaningful AFTER "sustained" — guard against a fade that was
  // logged before the token ever sustained (which produced negative windows).
  if (milestone === "fading" && db[mint].events.sustained == null) return;
  // record the FIRST time each milestone happens, with the price at that moment
  if (db[mint].events[milestone] == null) {
    db[mint].events[milestone] = Date.now();
    if (data.price != null && db[mint].prices[milestone] == null) db[mint].prices[milestone] = data.price;
  }
  Object.assign(db[mint].data, data);
  if (isNew) prune(db);   // only prune when the store actually grows
  save();
}

// Feature snapshot AT THE SUSTAINED MOMENT — combines t=0 launch data with the live
// market state, so we can later correlate which features separate runners from duds.
export function recordFeatures(mint, symbol, features) {
  if (!mint) return;
  const db = load();
  if (!db[mint]) db[mint] = { mint, symbol: symbol || "?", events: {}, prices: {}, data: {} };
  if (db[mint].data.f_captured) return;    // snapshot once, at first sustained
  Object.assign(db[mint].data, features, { f_captured: 1 });
  save();
}

// Passive paper result: the max a token reached AFTER hitting sustained, whether or
// not it was bought. This is the opportunity distribution — does upside actually follow?
export function recordPeak(mint, symbol, { peakPct, timeToPeakS, trackedS, drawdownAfterPeak, dragAtReady, upsideFromReady }) {
  if (!mint) return;
  const db = load();
  if (!db[mint]) db[mint] = { mint, symbol: symbol || "?", events: {}, prices: {}, data: {} };
  db[mint].data.peakPct = peakPct;
  db[mint].data.timeToPeakS = timeToPeakS;
  db[mint].data.trackedS = trackedS;
  if (drawdownAfterPeak != null) db[mint].data.drawdownAfterPeak = drawdownAfterPeak;
  if (dragAtReady != null) db[mint].data.dragAtReady = dragAtReady;
  if (upsideFromReady != null) db[mint].data.upsideFromReady = upsideFromReady;
  save();
}

export function getLog() { return Object.values(load()); }

// Price recorded at a given milestone (used by the entry headroom gate to measure
// how far a token has already run above its sustained trigger price).
export function getMilestonePrice(mint, milestone = "sustained") {
  try { return load()[mint]?.prices?.[milestone] ?? null; } catch { return null; }
}
export function clearLog() { cache = {}; save(); }

// Derived per-token row (seconds between milestones + price moves between them)
export function deriveRow(t) {
  const e = t.events || {};
  const p = t.prices || {};
  const s = (a, b) => (e[a] != null && e[b] != null ? (e[b] - e[a]) / 1000 : null);
  const mv = (a, b) => (p[a] > 0 && p[b] != null ? ((p[b] - p[a]) / p[a]) * 100 : null);
  return {
    symbol: t.symbol, mint: t.mint,
    score: t.data?.score ?? "", devSol: t.data?.devSol ?? "",
    source: t.data?.source ?? "",
    window_s:   s("sustained", "fading"),   // how long the window stayed open
    decision_s: s("sustained", "queued"),   // your decision time
    reaction_s: s("queued", "bought"),      // execution speed
    hold_s:     s("bought", "sold"),
    inTime:     e.bought != null && e.fading != null ? (e.bought < e.fading ? "yes" : "LATE")
                : (e.bought != null ? "n/a" : ""),
    // PASSIVE PAPER RESULT — max upside after sustained, whether or not bought
    upside_pct:      t.data?.peakPct ?? "",           // sustained → peak (the opportunity)
    time_to_peak_s:  t.data?.timeToPeakS ?? "",
    dd_after_peak:   t.data?.drawdownAfterPeak ?? "", // how fast it gave back after peak
    // did the token peak AFTER we exited? (exit-too-early vs entry-too-late diagnosis)
    peaked_after_exit: (() => {
      if (e.sold == null || e.sustained == null || t.data?.timeToPeakS == null) return "";
      const peakAt = e.sustained + t.data.timeToPeakS * 1000;
      return peakAt > e.sold ? "yes" : "no";
    })(),
    peak_after_exit_s: (() => {
      if (e.sold == null || e.sustained == null || t.data?.timeToPeakS == null) return "";
      const gap = (e.sustained + t.data.timeToPeakS * 1000 - e.sold) / 1000;
      return gap > 0 ? Math.round(gap) : "";
    })(),
    // ready-point metrics: what the persistence gate actually costs and leaves
    drag_at_ready:     t.data?.dragAtReady ?? "",      // run-up from sustained → gate open
    upside_from_ready: t.data?.upsideFromReady ?? "",
    // (ladder_x*_s / extended_tracked retired 2026-09-26 — superseded by fc_* columns)
    tracked_s:       t.data?.trackedS ?? "",
    // ── feature snapshot at the sustained moment (for runner-vs-dud analysis) ──
    f_devSol:        t.data?.f_devSol ?? "",
    f_priorGrads:    t.data?.f_priorGrads ?? "",
    f_priorCount:    t.data?.f_priorCount ?? "",
    f_isMayhem:      t.data?.f_isMayhem ?? "",
    f_liq:           t.data?.f_liq ?? "",
    f_liqSol:        t.data?.f_liqSol ?? "",
    f_fdv:           t.data?.f_fdv ?? "",
    f_ageMin:        t.data?.f_ageMin ?? "",
    f_vol5m:         t.data?.f_vol5m ?? "",
    f_volH1:         t.data?.f_volH1 ?? "",
    f_quote_symbol:  t.data?.f_quote_symbol ?? "",
    f_sol_quoted:    t.data?.f_sol_quoted ?? "",
    // liquidity WAS captured into features but never exported — needed to size trades
    // against the real pool rather than an FDV proxy
    f_volLiq:        t.data?.f_volLiq ?? "",
    f_buyRatio5m:    t.data?.f_buyRatio5m ?? "",
    f_buyRatioH1:    t.data?.f_buyRatioH1 ?? "",
    f_pcH1:          t.data?.f_pcH1 ?? "",
    f_hasSocials:    t.data?.f_hasSocials ?? "",
    f_hasWebsite:    t.data?.f_hasWebsite ?? "",
    f_nPairs:        t.data?.f_nPairs ?? "",
    f_boosts:        t.data?.f_boosts ?? "",
    f_passedFilter:  t.data?.f_passedFilter ?? "",
    // price moves between milestones (the trajectory)
    move_window_pct:    mv("sustained", "fading"),   // total move across the sustained window
    slip_to_buy_pct:    mv("sustained", "bought"),   // how much it ran before you got in
    // execution-cost instrument: decision price vs actual fill (the ~15pt gap hunt)
    entry_slip_pct:     t.data?.entry_slip_pct ?? "",
    // real bonding-curve reserves (replaces the empty DexScreener liquidity columns)
    curve_real_sol:      t.data?.curve_real_sol ?? "",
    curve_virt_sol:      t.data?.curve_virt_sol ?? "",
    curve_complete:      t.data?.curve_complete ?? "",
    curve_impact_pct:    t.data?.curve_impact_pct ?? "",
    curve_max_size_5pct: t.data?.curve_max_size_5pct ?? "",
    // failed-buy capture (previously invisible — trade log was survivorship-biased)
    buy_failed:          t.data?.buy_failed ?? "",
    buy_fail_reason:     t.data?.buy_fail_reason ?? "",
    buy_fail_stage:      t.data?.buy_fail_stage ?? "",
    decision_price:     t.data?.decisionPrice ?? "",
    sol_spent:          t.data?.sol_spent ?? "",
    sol_over_stake:     t.data?.sol_over_stake ?? "",
    after_buy_pct:      mv("bought", "fading"),       // upside still available at your entry
    pnlPct:     t.data?.pnlPct ?? "",
    peakPnlPct: t.data?.peakPnlPct ?? "",
    exitReason: t.data?.exitReason ?? "",
    partial_taken:     t.data?.partialTaken ? "yes" : "",
    partial_pct:       t.data?.partialPct ?? "",
    partial_proceeds:  t.data?.partialProceeds ?? "",
    partial_estimated: t.data?.partialEstimated ? "yes" : "",
    sol_received:      t.data?.solReceived ?? "",
    // exit-cost instrument: what the exit trigger promised vs what settled
    trigger_price:     t.data?.trigger_price ?? "",
    exit_slip_pct:     t.data?.exit_slip_pct ?? "",
    exit_latency_ms:   t.data?.exit_latency_ms ?? "",
    expected_proceeds: t.data?.expected_proceeds ?? "",
    // curve-derived paper benchmark (feed-independent)
    curve_entry_price:   t.data?.curve_entry_price ?? "",
    curve_trigger_price: t.data?.curve_trigger_price ?? "",
    curve_paper_pct:     t.data?.curve_paper_pct ?? "",
    curve_peak_pct:      t.data?.curve_peak_pct ?? "",
    curve_exec_gap_pct:  t.data?.curve_exec_gap_pct ?? "",
    // ATA rent refund (separate tx after the sell) — add to sol_received for true net
    // live | paper — set on bought/sold/buy_failed. Never pool the two.
    trade_mode:          t.data?.trade_mode ?? "",
    sim_venue:           t.data?.sim_venue ?? "",
    sim_exit_venue:      t.data?.sim_exit_venue ?? "",
    sim_fill_move_pct:   t.data?.sim_fill_move_pct ?? "",
    exit_price_source:   t.data?.exit_price_source ?? "",

    // holder / dump watch (holderWatch.js) — curve-priced, from the sustained moment
    h_source: t.data?.h_source ?? "",
    h_token_program: t.data?.h_token_program ?? "",
    h_init_at: t.data?.h_init_at ?? "",
    h_top1_pct: t.data?.h_top1_pct ?? "",
    h_top5_pct: t.data?.h_top5_pct ?? "",
    h_top10_pct: t.data?.h_top10_pct ?? "",
    h_holders_seen: t.data?.h_holders_seen ?? "",
    h_dev_rank: t.data?.h_dev_rank ?? "",
    h_dev_initial_pct: t.data?.h_dev_initial_pct ?? "",
    h_start_at: t.data?.h_start_at ?? "",
    h_end_at: t.data?.h_end_at ?? "",
    h_samples: t.data?.h_samples ?? "",
    h_max_gap_s: t.data?.h_max_gap_s ?? "",
    h_dev_pct_start: t.data?.h_dev_pct_start ?? "",
    h_dev_sold_before_start: t.data?.h_dev_sold_before_start ?? "",
    h_dev_first_sell_at: t.data?.h_dev_first_sell_at ?? "",
    h_dev_first_sell_s: t.data?.h_dev_first_sell_s ?? "",
    h_dev_first_sell_frac: t.data?.h_dev_first_sell_frac ?? "",
    h_dev_sold_frac: t.data?.h_dev_sold_frac ?? "",
    h_curve_peak_pct: t.data?.h_curve_peak_pct ?? "",
    h_curve_min_pct: t.data?.h_curve_min_pct ?? "",
    h_max_step_drop_pct: t.data?.h_max_step_drop_pct ?? "",
    h_max_step_drop_at: t.data?.h_max_step_drop_at ?? "",
    h_dump: t.data?.h_dump ?? "",
    h_dump_with_dev_sell: t.data?.h_dump_with_dev_sell ?? "",
    h_graduated_at: t.data?.h_graduated_at ?? "",
    sell_fail_count:     t.data?.sell_fail_count ?? "",
    sell_fail_fee_sol:   t.data?.sell_fail_fee_sol ?? "",
    sell_delay_ms:       t.data?.sell_delay_ms ?? "",
    sell_delay_cost_pct: t.data?.sell_delay_cost_pct ?? "",
    rent_reclaimed_sol:  t.data?.rent_reclaimed_sol ?? "",
    rent_reclaim_estimated: t.data?.rent_reclaim_estimated ?? "",
    // free-carry residual path, as multiples of the TP price (freeCarry.js)
    fc_status: t.data?.fc_status ?? "", fc_base: t.data?.fc_base ?? "",
    fc_tp_curve_price: t.data?.fc_tp_curve_price ?? "",
    fc_span_s: t.data?.fc_span_s ?? "", fc_samples: t.data?.fc_samples ?? "",
    fc_curve_samples: t.data?.fc_curve_samples ?? "", fc_max_gap_s: t.data?.fc_max_gap_s ?? "",
    fc_max_mult: t.data?.fc_max_mult ?? "", fc_max_s: t.data?.fc_max_s ?? "",
    fc_min_mult: t.data?.fc_min_mult ?? "", fc_min_s: t.data?.fc_min_s ?? "",
    fc_terminal_mult: t.data?.fc_terminal_mult ?? "", fc_terminal_src: t.data?.fc_terminal_src ?? "",
    fc_x2_s: t.data?.fc_x2_s ?? "", fc_x5_s: t.data?.fc_x5_s ?? "", fc_x10_s: t.data?.fc_x10_s ?? "",
    fc_x2_src: t.data?.fc_x2_src ?? "", fc_graduated_s: t.data?.fc_graduated_s ?? "",
    fc_live_5m: t.data?.fc_live_5m ?? "", fc_max_sweep_gap_s: t.data?.fc_max_sweep_gap_s ?? "",
    fc_censored: t.data?.fc_censored ?? "",
    fc_unit_bug: t.data?.fc_unit_bug ?? "",
    // failed-buy cost (landed-but-failed txs still pay fees)
    buy_fail_fee_sol: t.data?.buy_fail_fee_sol ?? "", buy_fail_sig: t.data?.buy_fail_sig ?? "",
    // absolute prices at each milestone
    price_eligible:  p.eligible  ?? "", price_sustained: p.sustained ?? "",
    price_queued:    p.queued    ?? "", price_bought:    p.bought    ?? "",
    price_fading:    p.fading    ?? "", price_sold:      p.sold      ?? "",
    price_collapsed: p.collapsed ?? "",
    t_eligible:  e.eligible  ? new Date(e.eligible).toISOString()  : "",
    t_sustained: e.sustained ? new Date(e.sustained).toISOString() : "",
    t_queued:    e.queued    ? new Date(e.queued).toISOString()    : "",
    t_bought:    e.bought    ? new Date(e.bought).toISOString()    : "",
    t_fading:    e.fading    ? new Date(e.fading).toISOString()    : "",
    t_collapsed: e.collapsed ? new Date(e.collapsed).toISOString() : "",
    t_sold:      e.sold      ? new Date(e.sold).toISOString()      : "",
  };
}

export function toCSV() {
  const rows = getLog().map(deriveRow);
  if (!rows.length) return "";
  const cols = Object.keys(rows[0]);
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  return [cols.join(","), ...rows.map(r => cols.map(c => esc(r[c])).join(","))].join("\n");
}

export function summary() {
  const rows = getLog().map(deriveRow);
  const bought = rows.filter(r => r.t_bought);
  const sold = rows.filter(r => r.pnlPct !== "" && r.pnlPct != null);
  const avg = (arr, k) => {
    const v = arr.map(r => r[k]).filter(x => x != null && x !== "");
    return v.length ? v.reduce((a, b) => a + Number(b), 0) / v.length : null;
  };
  const wins = sold.filter(r => Number(r.pnlPct) > 0).length;
  // Opportunity distribution: of sustained tokens passively tracked, how much upside
  // actually followed — the answer to "is the profit even there?"
  const withPeak = rows.filter(r => r.upside_pct !== "" && r.upside_pct != null);
  const peaks = withPeak.map(r => Number(r.upside_pct));
  const med = (a) => { if (!a.length) return null; const b=[...a].sort((x,y)=>x-y); const m=b.length>>1; return b.length%2?b[m]:(b[m-1]+b[m])/2; };
  const pctReaching = (thr) => peaks.length ? peaks.filter(p => p >= thr).length / peaks.length : null;
  return {
    tracked: rows.length,
    eligible: rows.filter(r => r.t_eligible).length,
    sustained: rows.filter(r => r.t_sustained).length,
    bought: bought.length,
    sold: sold.length,
    avgWindowS:   avg(rows, "window_s"),
    avgDecisionS: avg(bought, "decision_s"),
    avgReactionS: avg(bought, "reaction_s"),
    avgWindowMove: avg(rows, "move_window_pct"),   // avg price move across the window
    avgSlipToBuy:  avg(bought, "slip_to_buy_pct"), // avg run-up before you got in
    avgAfterBuy:   avg(bought, "after_buy_pct"),   // avg upside left at your entry
    boughtInTime: bought.length ? bought.filter(r => r.inTime === "yes").length / bought.length : null,
    winRate: sold.length ? wins / sold.length : null,
    avgPnl: avg(sold, "pnlPct"),
    opp_n: withPeak.length,
    opp_medianPeak: med(peaks),
    opp_over20: pctReaching(20),
    opp_over50: pctReaching(50),
    opp_over100: pctReaching(100),
    opp_medianTimeToPeak: med(withPeak.map(r => Number(r.time_to_peak_s)).filter(x => !isNaN(x))),
    // control-group comparison: does the actionable filter actually beat the rest?
    filt_pass_n:  withPeak.filter(r => r.f_passedFilter === 1 || r.f_passedFilter === "1").length,
    filt_pass_hit20: (() => { const g = withPeak.filter(r => r.f_passedFilter === 1 || r.f_passedFilter === "1"); return g.length ? g.filter(r => Number(r.upside_pct) >= 20).length / g.length : null; })(),
    filt_pass_med: (() => { const g = withPeak.filter(r => r.f_passedFilter === 1 || r.f_passedFilter === "1").map(r => Number(r.upside_pct)); return med(g); })(),
    filt_fail_n:  withPeak.filter(r => r.f_passedFilter === 0 || r.f_passedFilter === "0").length,
    filt_fail_hit20: (() => { const g = withPeak.filter(r => r.f_passedFilter === 0 || r.f_passedFilter === "0"); return g.length ? g.filter(r => Number(r.upside_pct) >= 20).length / g.length : null; })(),
    filt_fail_med: (() => { const g = withPeak.filter(r => r.f_passedFilter === 0 || r.f_passedFilter === "0").map(r => Number(r.upside_pct)); return med(g); })(),
    // REALISED vs PAPER — for actual trades: what the token offered (paper peak from
    // sustained) vs what you were up at your entry vs what you actually kept.
    rvp_n: sold.length,
    rvp_paperPeak: avg(sold, "upside_pct"),     // max available from the sustained price
    rvp_yourPeak:  avg(sold, "peakPnlPct"),     // max you were up from YOUR entry
    rvp_realised:  avg(sold, "pnlPct"),         // what you actually closed at
    rvp_entryDrag: avg(sold, "slip_to_buy_pct"),// run-up you paid before entering
    // exit diagnosis: share of closed trades where the peak came AFTER the exit
    exitedEarly: (() => {
      const g = rows.filter(r => r.peaked_after_exit === "yes" || r.peaked_after_exit === "no");
      if (!g.length) return null;
      return g.filter(r => r.peaked_after_exit === "yes").length / g.length;
    })(),
    rvp_capture: (() => {
      const g = sold.filter(r => Number(r.peakPnlPct) > 0);
      if (!g.length) return null;
      return g.reduce((a, r) => a + Number(r.pnlPct) / Number(r.peakPnlPct), 0) / g.length;
    })(),
  };
}

// ── LIVE vs PAPER scorecard ─────────────────────────────────────────────────────
// Per trade mode, never pooled. Implements the evaluation rules agreed with the
// research chat: one observation per mint, rent-adjusted P&L (rent_reclaimed_sol as
// recorded), and a percentile bootstrap CI on the mean instead of a pass/fail
// fragility reading. Failed-buy fees are charged against the mode's net SOL.
export function modeScorecard(mode) {
  const rows = getLog().map(deriveRow).filter(r => r.trade_mode === mode);
  const sold = rows.filter(r => r.pnlPct !== "" && r.pnlPct != null && r.sol_spent !== "");
  const adj = sold.map(r => {
    const spent = Number(r.sol_spent) || 0;
    const rent = Number(r.rent_reclaimed_sol) || 0;
    return Number(r.pnlPct) + (spent > 0 ? (rent / spent) * 100 : 0);
  });
  const n = adj.length;
  const mean = n ? adj.reduce((a, b) => a + b, 0) / n : null;
  let ci = null;
  if (n >= 10) {
    const B = 2000, means = new Array(B);
    for (let b = 0; b < B; b++) {
      let sum = 0;
      for (let i = 0; i < n; i++) sum += adj[(Math.random() * n) | 0];
      means[b] = sum / n;
    }
    means.sort((x, y) => x - y);
    ci = [means[Math.floor(0.025 * B)], means[Math.floor(0.975 * B)]];
  }
  const netSol = sold.reduce((a, r) => a + (Number(r.sol_received) || 0) - (Number(r.sol_spent) || 0)
    + (Number(r.rent_reclaimed_sol) || 0), 0)
    - rows.reduce((a, r) => a + (Number(r.buy_fail_fee_sol) || 0) + (Number(r.sell_fail_fee_sol) || 0), 0);
  return {
    mode, n,
    wins: adj.filter(x => x > 0).length,
    meanAdj: mean, ci,
    netSol,
    buyFails: rows.filter(r => r.buy_failed === 1 || r.buy_failed === "1").length,
    tailLosses: adj.filter(x => x < -25).length,
  };
}

export function downloadCSV() {
  const csv = toCSV();
  if (!csv) return;
  const blob = new Blob([csv], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = `token-lifecycle-${new Date().toISOString().slice(0,10)}.csv`;
  a.click(); URL.revokeObjectURL(url);
}
