// pumpStream.js — live PumpPortal feed (free, no key): token creations + migrations.
//
// Maintains the creator track record in the browser (persisted), scores every new
// launch at t=0, and exposes a ranked live feed. Migrations (graduations) flow back
// into the creator history so the track-record signal sharpens over time.
//
// Free stream gives subscribeNewToken + subscribeMigration. Trades (subscribeTokenTrade)
// require a funded key and are NOT needed for the launch-score signal.

import { useEffect, useRef, useState, useCallback } from "react";
import { CreatorHistory, launchScore, markGraduated } from "./launchScore.js";
import { fetchTokenActivity, computeTiming, isSolQuoted } from "./tradingEngine.js";
import { logMilestone, recordPeak, recordFeatures } from "./lifecycleLog.js";
import { setGradPriceFallback, recordGraduation, recordGradSnapshot, recordCreatorEvent,
         recordTrajectoryStart, recordTrajectorySnapshot,
         getPendingGradTracking } from "./discoveryLog.js";
import { kvGet, kvSet } from "./kvStore.js";
import { watchToken } from "./holderWatch.js";
import { bgSetInterval, bgClearInterval } from "./bgClock.js";

const URL = "wss://pumpportal.fun/api/data";

// Framework-agnostic engine: connect, score, callback. UI subscribes via the hook.
// ── PIPELINE THROUGHPUT DIAGNOSTICS ────────────────────────────────────────────
// A token needs ~4–5 minutes of residence to queue: 90s confirm window, ≥4 polls
// spanning ≥54s to read as sustained, then a 75s continuous hold. Two things can make
// that impossible while the feed still LOOKS alive: the launch list (newest-N) turning
// over faster than that, and the poll budget being spread across too many tokens.
// Both scale with launch rate, so they fail together and silently. Exposed here so
// the funnel log can show them.
export const streamDiag = { arrivals: [], pool: 0, batch: 0, sampleEveryS: null, evictedInProgress: 0 };
function launchesPerMin() {
  const now = Date.now();
  streamDiag.arrivals = streamDiag.arrivals.filter(t => now - t < 300000);
  return streamDiag.arrivals.length / 5;
}
export function getStreamDiag() {
  return { ...streamDiag, perMin: +launchesPerMin().toFixed(1), arrivals: undefined };
}

export function createPumpStream({ onLaunch, onMigration, onStatus }) {
  // 2026-11-20: "WebSocket connection to wss://pumpportal.fun/api/data failed", recurring.
  // PumpPortal allows ONE websocket per client and times out clients that "repeatedly
  // attempt to open many websocket connections" (bans expire hourly). The old reconnect
  // retried every ≤6s forever — against a timeout that is ~600 attempts an hour, which can
  // keep renewing the ban — and a second tab of the app opened a second connection.
  // Now: (1) exponential backoff with jitter up to 5 min, so a ban can expire; (2) a
  // browser lock so only ONE tab of the app streams at a time; (3) clear console lines.
  let ws = null, stop = false, retry = 0, opened = 0, releaseLock = null, retryTimer = null;
  const history = new CreatorHistory();
  const BACKOFF_S = [2, 5, 10, 30, 60, 120, 300];

  function scheduleReconnect() {
    if (stop) return;
    const base = BACKOFF_S[Math.min(retry, BACKOFF_S.length - 1)];
    const wait = Math.round(base * (0.8 + Math.random() * 0.4));
    retry++;
    onStatus?.(retry >= 4 ? "blocked" : "reconnecting");
    console.warn(`[stream] PumpPortal connection lost/failed (attempt ${retry}) — retrying in ${wait}s`
      + (retry >= 4 ? ". Repeated failures: PumpPortal may have timed this IP out (bans expire hourly), "
        + "or the service is down. Close any other tab running the app." : ""));
    retryTimer = setTimeout(connect, wait * 1000);
  }

  function connect() {
    if (stop) return;
    onStatus?.("connecting");
    try { ws = new WebSocket(URL); } catch { scheduleReconnect(); return; }

    ws.onopen = () => {
      if (retry > 0) console.warn(`[stream] PumpPortal reconnected after ${retry} attempt(s)`);
      retry = 0; opened++;
      onStatus?.("live");
      ws.send(JSON.stringify({ method: "subscribeNewToken" }));
      ws.send(JSON.stringify({ method: "subscribeMigration" }));
    };

    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m.message) return;                       // subscription ack / notice
      const tx = (m.txType || m.type || "").toLowerCase();

      if (tx === "create" && m.mint && m.traderPublicKey) {
        const prior = history.priorFor(m.traderPublicKey); // BEFORE recording (leak-free)
        const scored = launchScore(m, prior);
        history.recordCreate(m.mint, m.traderPublicKey);
        onLaunch?.({
          mint: m.mint,
          creator: m.traderPublicKey,
          symbol: m.symbol || "?",
          name: m.name || "",
          devSol: Number(m.solAmount) || 0,
          devTokens: Number(m.initialBuy) || 0,     // dev's initial token buy (whole tokens)
          marketCapSol: Number(m.marketCapSol) || 0,
          vSol: Number(m.vSolInBondingCurve) || 0,
          vTokens: Number(m.vTokensInBondingCurve) || 0,
          // bonding-curve price at creation, in SOL per token (reserves ratio)
          priceSol: Number(m.vTokensInBondingCurve) > 0
            ? Number(m.vSolInBondingCurve) / Number(m.vTokensInBondingCurve) : 0,
          isMayhem: !!m.is_mayhem_mode,
          pool: m.pool || "pump",
          ts: Date.now(),
          ...scored,
        });
      } else if (tx.includes("migrat") && m.mint) {
        history.recordMigration(m.mint);
        markGraduated(m.mint);                        // for live badges in feed/queue/positions
        onMigration?.({ mint: m.mint, ts: Date.now() });
      }
    };

    ws.onclose = () => { if (!stop) scheduleReconnect(); };
    ws.onerror = () => { try { ws.close(); } catch {} };   // onclose handles the retry
  }

  // Single-tab lock: a second tab waits instead of opening a second connection, and takes
  // over automatically if the first tab closes.
  if (typeof navigator !== "undefined" && navigator.locks?.request) {
    onStatus?.("other_tab");
    navigator.locks.request("solscanner-pumpportal-stream", () => {
      if (stop) return;
      connect();
      return new Promise((resolve) => { releaseLock = resolve; });
    }).catch(() => connect());
  } else {
    connect();
  }

  return {
    history,
    close() {
      stop = true;
      clearTimeout(retryTimer);
      try { ws && ws.close(); } catch {}
      releaseLock?.();
    },
  };
}

// ── Assess a launch: is it alive, SELLABLE, and actually MOVING? ──────────────
// Combines the round-trip sellability probe with DexScreener 5-minute activity.
// States:
//   eligible  — sellable + active (>= minTrades5m) + not collapsed   → queueable
//   stagnant  — sellable but little/no activity (e.g. a single trade) → NOT queueable
//   collapsed — price down hard, liquidity drained, or can't recover  → NOT queueable
//   no_route  — not listed on DexScreener yet (keeps polling, NOT terminal)
// `full` runs the round-trip (sellability); refreshes skip it and reuse `sellable`.
// ── Assess a launch: is it alive and actually MOVING? ─────────────────────────
// NOTE: this used to probe Jupiter (simulateRoundTrip) to decide "sellable". That was
// left over from Jupiter execution and is now WRONG: fresh bonding-curve tokens aren't
// routable on Jupiter, so every token failed as no_route and nothing ever reached
// eligible — starving the whole pipeline. We now execute on the curve via PumpPortal,
// where sellability is inherent, so eligibility is judged purely on live activity.
// States: eligible | stagnant | collapsed | no_route (not listed yet)
async function assessLaunch(mint, opts) {
  const { minTrades5m, minLiqUsd, collapseDropPct } = opts;
  const act = await fetchTokenActivity(mint);
  if (!act) {
    // Not on DexScreener yet — no observable activity, keep checking.
    return { state: "no_route", sellable: true, at: Date.now() };
  }
  const base = { sellable: true, at: Date.now(), ...act };
  if (act.liq > 0 && act.liq < minLiqUsd)      return { state: "collapsed", ...base };
  if (act.priceChange5m <= -collapseDropPct)   return { state: "collapsed", ...base };
  if (act.trades5m < minTrades5m)              return { state: "stagnant",  ...base };
  return { state: "eligible", ...base };
}

// React hook: ranked live feed + connection status + creator-history stats.
// Polls activity/eligibility so momentum stays live and stagnant→active transitions surface.
const PIPE_MAX_AGE_MS = 15 * 60 * 1000;   // past this, a token is no longer "in progress"
const PIPE_HARD_CAP = 200;               // memory / poll-budget ceiling on in-progress tokens

export function useLaunchStream({
  enabled = true, keep = 80,
  confirmWindowSec = 90, probeSol = 0.05, minRecovery = 0.7,
  minTrades5m = 4, minLiqUsd = 400, collapseDropPct = 40,
  sustainSec = 90, minSamples = 4,
  minSustainScore = 60,
  minSustainedAgeSec = 75,
  minSustainPcH1 = 40, maxSustainPcH1 = 120, minSustainVolH1 = 1500,
  validateMinScore = 40,
  queueMinScore = 68,
} = {}) {
  const [launches, setLaunches] = useState([]);
  const [status, setStatus]     = useState("idle");
  const [stats, setStats]       = useState({ creators: 0, grads: 0, mints: 0 });
  const [migrations, setMigrations] = useState(0);
  const engineRef = useRef(null);
  const launchesRef = useRef([]);
  const trackRef = useRef(new Map());   // mint -> passive peak-tracking state
  const gradTrackRef = useRef(new Map());       // mint -> post-graduation path tracking
  const trajTrackRef = useRef(new Map());       // mint -> post-READY trajectory tracking
  const discoveryEnabledRef = useRef(true);     // passive; on by default, cheap
  useEffect(() => { launchesRef.current = launches; }, [launches]);
  const cfgRef = useRef({});
  useEffect(() => {
    cfgRef.current = { confirmWindowSec, probeSol, minRecovery, minTrades5m,
                       minLiqUsd, collapseDropPct, sustainSec, minSamples, minSustainScore,
                       minSustainPcH1, maxSustainPcH1, minSustainVolH1, validateMinScore, queueMinScore };
  }, [confirmWindowSec, probeSol, minRecovery, minTrades5m, minLiqUsd, collapseDropPct, sustainSec, minSamples, minSustainScore, minSustainPcH1, maxSustainPcH1, minSustainVolH1, validateMinScore, queueMinScore]);

  useEffect(() => {
    if (!enabled) { setStatus("off"); return; }
    const engine = createPumpStream({
      onLaunch: (l) => {
        streamDiag.arrivals.push(Date.now());
        if (l.creator) { try { recordCreatorEvent(l.creator, "seen"); } catch { /* passive */ } }
        setLaunches((prev) => {
          if (prev.some((x) => x.mint === l.mint)) return prev;   // dedupe by mint
          const next = [{ ...l, eligibility: { state: "pending" } }, ...prev];
          if (next.length <= keep) return next;
          // EVICTION. Previously a plain newest-N cut: when launch rate rises, every
          // token was pushed out before it could finish confirm → sustained → hold, and
          // the pipeline queued nothing while the feed looked busy (2026-10: 3 days of
          // zero, funnel stuck at not-eligible 73–80 of 80). Now tokens that can never
          // queue go first (below the polling score floor, collapsed, graduated, or past
          // the pipeline age), and a token still in progress is never pushed out by
          // newer launches. Display stays newest-first.
          const now = Date.now();
          const minS = cfgRef.current?.validateMinScore ?? 40;
          const inProgress = (x) => !x.graduated && x.eligibility?.state !== "collapsed"
            && (x.score ?? 0) >= minS && now - (x.ts || now) < PIPE_MAX_AGE_MS;
          const live = next.filter(inProgress).slice(0, PIPE_HARD_CAP);
          const rest = next.filter((x) => !inProgress(x)).slice(0, Math.max(0, keep - live.length));
          const keepSet = new Set([...live, ...rest].map((x) => x.mint));
          if (next.filter(inProgress).length > PIPE_HARD_CAP) streamDiag.evictedInProgress++;
          return next.filter((x) => keepSet.has(x.mint));
        });
        setStats(engine.history.stats());
      },
      onMigration: (mg) => {
        setMigrations((n) => n + 1);
        setStats(engine.history.stats());
        setLaunches((prev) => prev.map((x) => {
          if (x.mint !== mg.mint) return x;
          // DISCOVERY (passive): record the graduation event + seed post-grad tracking.
          // Wrapped so any failure here can never affect the live feed / trading.
          try {
            if (discoveryEnabledRef.current) {
              recordGraduation(x.mint, x.symbol, {
                creator: x.creator || "",
                venue: (mg.pool || mg.venue || "").toString(),
                // launchToGradSec: x.ts is the FIRST-SEEN time on this stream, which is
                // absent for anything we only met at migration. Fall back to the peak
                // tracker's startedAt, then to the sustained time, before giving up —
                // 641/898 rows previously exported empty.
                launchToGradSec: (() => {
                  const tr = trackRef.current?.get(x.mint);
                  const base = x.ts || tr?.startedAt || tr?.sustainedTime || null;
                  return base ? Math.round((Date.now() - base) / 1000) : "";
                })(),
                priceAtGrad: x.eligibility?.priceUsd ?? "",
                mcapAtGrad: x.eligibility?.marketCap ?? "",
                // peakBeforeGrad: x.peakPct NEVER existed on the launch object — peak is
                // held in the tracker and only written out at finalisation, so this
                // column was null on every row. Read it from the tracker instead.
                peakBeforeGrad: (() => {
                  const tr = trackRef.current?.get(x.mint);
                  if (!tr || !(tr.sustainedPrice > 0) || !(tr.peakPrice > 0)) return "";
                  return +(((tr.peakPrice - tr.sustainedPrice) / tr.sustainedPrice) * 100).toFixed(1);
                })(),
                f_devSol: x.f_devSol ?? x.devSol ?? "",
                f_priorGrads: x.f_priorGrads ?? x.priorGrads ?? "",
                f_priorCount: x.f_priorCount ?? x.priorCount ?? "",
                f_buyRatio: x.eligibility?.buyRatio ?? "",
              });
              if (x.creator) recordCreatorEvent(x.creator, "graduated");
              gradTrackRef.current.set(x.mint, { symbol: x.symbol, creator: x.creator || "", gradAt: Date.now(), done: {} });
            }
          } catch { /* discovery must never break the feed */ }
          return { ...x, graduated: true };
        }));
      },
      onStatus: setStatus,
    });
    engineRef.current = engine;
    setStats(engine.history.stats());
    return () => engine.close();
  }, [enabled, keep]);

  // Polling loop: refresh activity + eligibility for eligible/stagnant/pending
  // launches past the confirmation window (terminal dead states are left alone).
  useEffect(() => {
    if (!enabled) return;
    // Only "collapsed" is genuinely dead. "no_route" just means not listed on
    // DexScreener yet — it MUST stay pollable or tokens get written off permanently
    // before they ever list (which zeroed the pipeline).
    const TERMINAL = new Set(["collapsed"]);
    const iv = bgSetInterval(() => {
      const c = cfgRef.current;
      const now = Date.now();
      const pool = launchesRef.current;
      const due = pool
        .filter((l) => !l.graduated
          && (l.score ?? 0) >= c.validateMinScore
          && now - l.ts >= c.confirmWindowSec * 1000
          && !TERMINAL.has(l.eligibility?.state))
        // Queue-eligible scores first, then stalest. Tokens between validateMinScore and
        // minExecScore are polled only for passive research tracking and can never queue;
        // under load they must not dilute sampling of the ones that can.
        .sort((a, b) => {
          const qa = (a.score ?? 0) >= (c.queueMinScore ?? 0) ? 0 : 1;
          const qb = (b.score ?? 0) >= (c.queueMinScore ?? 0) ? 0 : 1;
          return qa - qb || (a.eligibility?.at || 0) - (b.eligibility?.at || 0);
        });
      // Adaptive poll batch: enough to sample every due token about every 21s (so 4
      // samples land inside the 90s sustain window), between 4 and 8 per 6s tick —
      // 40–80 DexScreener calls/min, inside its 300/min limit alongside the trackers.
      const batchN = Math.min(8, Math.max(4, Math.ceil(due.length / 3.5)));
      const batch = due.slice(0, batchN);
      const qPool = due.filter((l) => (l.score ?? 0) >= (c.queueMinScore ?? 0)).length;
      streamDiag.pool = due.length; streamDiag.qPool = qPool; streamDiag.batch = batchN;
      // sampling interval for the queue-eligible tokens (they are polled first)
      streamDiag.sampleEveryS = qPool ? +(Math.max(1, qPool / batchN) * 6).toFixed(0) : null;
      for (const l of batch) {
        const first = !l.eligibility?.at;
        if (first) {
          setLaunches((prev) => prev.map((x) =>
            x.mint === l.mint ? { ...x, eligibility: { ...x.eligibility, state: "checking" } } : x));
        }
        assessLaunch(l.mint, c)
          .then((res) => setLaunches((prev) => prev.map((x) => {
            if (x.mint !== l.mint) return x;
            // maintain a trend buffer (last ~20 samples ≈ 2 min at 6s polls)
            const bp = res.trades5m > 0 ? res.buys5m / res.trades5m : 0.5;
            const sample = { ts: Date.now(), price: res.priceUsd ?? 0,
                             trades: res.trades5m ?? 0, buys: res.buys5m ?? 0, sells: res.sells5m ?? 0 };
            const trend = [...(x.trend || []), sample].slice(-20);
            const timing = res.trades5m != null
              ? computeTiming(trend, { sustainSec: c.sustainSec, minSamples: c.minSamples })
              : "building";
            // lifecycle logging (first occurrence of each milestone is recorded)
            if (res.state === "eligible")  logMilestone(x.mint, x.symbol, "eligible", { score: x.score, devSol: x.devSol, price: res.priceUsd });
            if (res.state === "collapsed") logMilestone(x.mint, x.symbol, "collapsed", { price: res.priceUsd });
            // Continuous sustained clock: set when sustained begins, cleared the moment
            // it stops being sustained. Auto-queue requires this to reach minSustainedAgeSec,
            // so brief flashes (which the data shows are mostly duds) never get queued.
            const prevSince = x.eligibility?.sustainedSince ?? null;
            const sustainedSince = timing === "sustained" ? (prevSince || Date.now()) : null;
            if (timing === "sustained") {
              logMilestone(x.mint, x.symbol, "sustained", { price: res.priceUsd });
              // Holder / dump watch (capture only): passed and rejected tokens alike.
              if (!x._holderWatch && x.creator) {
                x._holderWatch = true;
                try { watchToken({ mint: x.mint, symbol: x.symbol, creator: x.creator,
                                   devInitialTokens: x.devTokens, source: "sustained" }); } catch {}
              }
              // DISCOVERY (passive): tally this creator's sustained count once per token,
              // so the creator ledger has a denominator for graduation rate.
              try {
                if (discoveryEnabledRef.current && x.creator && !x._discSustained) {
                  x._discSustained = true;
                  recordCreatorEvent(x.creator, "sustained");
                }
                // DISCOVERY (passive): begin trajectory capture at the READY point, so we
                // learn the SHAPE of the move (accelerating vs stalling) rather than one
                // 3-minute snapshot. Never read by the trading path.
                if (discoveryEnabledRef.current && !x._trajStarted && res.priceUsd > 0) {
                  x._trajStarted = true;
                  recordTrajectoryStart(x.mint, x.symbol, {
                    creator: x.creator || "", price: res.priceUsd, vol: res.volH1,
                    bp: res.trades5m > 0 ? +(res.buys5m / res.trades5m).toFixed(3) : "",
                    liq: res.liqSol, score: x.score, pc: res.priceChangeH1,
                  });
                  trajTrackRef.current.set(x.mint, { symbol: x.symbol, readyAt: Date.now(), done: {} });
                }
              } catch {}
              // liquidity: DexScreener usd is often empty for fresh pump pairs — fall
              // back to the SOL side of the pool as the liquidity measure.
              const liqUsd = res.liq || 0;
              const liqSol = res.liqSol || 0;
              const liqMeasure = liqUsd || liqSol;   // prefer usd, else SOL-denominated
              // ACTIONABLE FILTER (from the optimiser): non-mayhem + pcH1 in [floor, ceiling]
              // + volH1>=floor. The pcH1 CEILING is new (08-06 data): losers had HIGHER
              // median pcH1 (165%) than winners (109%) — tokens already up huge on the hour
              // are late-stage exhausted pumps that rarely go green from entry. Skipping the
              // over-extended ones should cut the "never went green" losers.
              // QUOTE-ASSET GATE (Custom Pairs, 2026-09-10). A non-SOL-quoted token
              // makes every SOL-denominated threshold meaningless. Log it, never trade it.
              const solQuoted = isSolQuoted(res);
              if (!solQuoted && !x._nonSolLogged) {
                x._nonSolLogged = true;
                console.warn(`[quote] ${x.symbol} EXCLUDED — quoted in ${res.quoteSymbol || "non-SOL"}, `
                  + `not SOL. SOL-denominated thresholds do not apply.`);
                logMilestone(x.mint, x.symbol, "excluded_non_sol_quote", {
                  price: res.priceUsd, quote_symbol: res.quoteSymbol || "",
                  quote_address: res.quoteAddress || "",
                });
              }
              const pcH1 = res.priceChangeH1 ?? 0;
              const passedFilter = solQuoted &&
                (x.isMayhem ? 0 : 1) &&
                (pcH1 >= c.minSustainPcH1) &&
                (pcH1 <= (c.maxSustainPcH1 ?? 120)) &&
                ((res.volH1 ?? 0) >= c.minSustainVolH1) ? 1 : 0;
              recordFeatures(x.mint, x.symbol, {
                f_devSol: x.devSol, f_launchMcapSol: x.marketCapSol,
                f_isMayhem: x.isMayhem ? 1 : 0,
                f_priorCount: x.priorCount, f_priorGrads: x.priorGrads,
                f_liq: liqUsd, f_liqSol: liqSol, f_fdv: res.fdv, f_ageMin: res.ageMin,
                f_vol5m: res.vol5m, f_volH1: res.volH1,
                f_buyRatio5m: res.trades5m ? +(res.buys5m / res.trades5m).toFixed(3) : null,
                f_buyRatioH1: res.tradesH1 ? +(res.buysH1 / res.tradesH1).toFixed(3) : null,
                f_pcH1: res.priceChangeH1,
                f_volLiq: liqMeasure ? +(res.vol5m / liqMeasure).toFixed(3) : null,
                f_hasSocials: res.hasSocials, f_hasWebsite: res.hasWebsite,
                f_nPairs: res.nPairs, f_boosts: res.boosts,
                f_passedFilter: passedFilter,
                f_quote_symbol: res.quoteSymbol || "",
                f_sol_quoted:   solQuoted ? 1 : 0,
              });
              // passive peak tracking — track ALL score-qualified sustained tokens
              // (control group included); the passedFilter flag lets us compare.
              if (res.priceUsd > 0 && (x.score ?? 0) >= c.minSustainScore
                  && !trackRef.current.has(x.mint) && trackRef.current.size < 60) {
                trackRef.current.set(x.mint, {
                  symbol: x.symbol, sustainedPrice: res.priceUsd, sustainedTime: Date.now(),
                  peakPrice: res.priceUsd, peakTime: Date.now(),
                  lastPrice: res.priceUsd, startedAt: Date.now(),
                });
              }
              // expose the filter result on the launch for feed display + auto-queue
              res._passedFilter = passedFilter;
            }
            if (timing === "fading")       logMilestone(x.mint, x.symbol, "fading", { price: res.priceUsd });
            return { ...x, trend, eligibility: { ...res, timing, buyPressure: bp,
              passedFilter: res._passedFilter ?? x.eligibility?.passedFilter,
              sustainedSince } };
          })))
          .catch(() => {});
      }
    }, 6000);
    return () => bgClearInterval(iv);
  }, [enabled]);

  usePeakTracker(trackRef, enabled, minSustainedAgeSec);
  useGradTracker(gradTrackRef, enabled);
  useTrajectoryTracker(trajTrackRef, enabled);

  const clear = useCallback(() => setLaunches([]), []);
  return { launches, status, stats, migrations, clear };
}

// Passive peak-tracking loop: follows every sustained token's price (bought or not)
// to record the max upside that followed — a paper-trade dataset for whether the
// opportunity is real. Uses DexScreener only (no Jupiter load). Defined as a hook
// helper so it shares the trackRef populated when tokens hit sustained.
// Post-graduation path tracker: after a token graduates, snapshot its price/pressure at
// fixed offsets (t+1/5/15/30/60m) so we can later ask "what do graduated tokens DO?".
// Fully passive research capture; bounded concurrency to respect the DexScreener limit.
// Trajectory tracker: after a token hits READY, snapshot it at +1/3/5 min so we can see
// whether the move is accelerating or stalling AT THE MOMENT WE'D BUY. Bounded
// concurrency, short-lived (drops each token after 5 min), fully passive.
function useTrajectoryTracker(trajTrackRef, enabled) {
  useEffect(() => {
    if (!enabled) return;
    const OFFSETS = [
      { label: "t+1m", ms: 60_000 },
      { label: "t+3m", ms: 180_000 },
      { label: "t+5m", ms: 300_000 },
    ];
    const iv = bgSetInterval(async () => {
      const map = trajTrackRef.current;
      if (!map.size) return;
      const now = Date.now();
      const entries = [...map.entries()].sort((a, b) => (a[1].lastSeen || 0) - (b[1].lastSeen || 0));
      for (const [mint, t] of entries.slice(0, 4)) {
        t.lastSeen = now;
        const age = now - t.readyAt;
        const due = OFFSETS.filter(o => age >= o.ms && !t.done[o.label]);
        if (!due.length) {
          if (age > 300_000 + 60_000) map.delete(mint);   // done after the last offset
          continue;
        }
        try {
          const act = await fetchTokenActivity(mint);
          if (act) {
            const bp = act.trades5m > 0 ? +(act.buys5m / act.trades5m).toFixed(3) : "";
            for (const o of due) {
              recordTrajectorySnapshot(mint, o.label,
                { price: act.priceUsd, vol: act.volH1, bp, trades5m: act.trades5m ?? "" });
              t.done[o.label] = true;
            }
          }
        } catch { /* passive — skip this tick */ }
      }
    }, 10000);
    return () => bgClearInterval(iv);
  }, [enabled, trajTrackRef]);
}

// Mints flagged for extended (24h) tracking because we took profit on them. The trading
// path writes here; the peak tracker reads it. Module-level so useTrading can call it
// without threading a ref through the component tree.
const extendedTrackMints = new Set();
export function flagExtendedTracking(mint) {
  if (mint) extendedTrackMints.add(mint);
}

function useGradTracker(gradTrackRef, enabled) {
  // Rehydrate the queue from persisted graduations on mount. Without this, every page
  // reload orphaned in-flight graduations and their post-grad path was never filled.
  useEffect(() => {
    if (!enabled) return;
    try {
      let restored = 0;
      for (const g of getPendingGradTracking()) {
        if (!gradTrackRef.current.has(g.mint)) { gradTrackRef.current.set(g.mint, g); restored++; }
      }
      if (restored) console.warn(`[gradtrack] resumed ${restored} graduations pending post-grad samples`);
    } catch { /* non-fatal */ }
  }, [enabled, gradTrackRef]);

  useEffect(() => {
    if (!enabled) return;
    const OFFSETS = [
      { label: "t+1m", ms: 60_000 }, { label: "t+5m", ms: 300_000 },
      { label: "t+15m", ms: 900_000 }, { label: "t+30m", ms: 1_800_000 },
      { label: "t+60m", ms: 3_600_000 },
    ];
    const iv = bgSetInterval(async () => {
      const map = gradTrackRef.current;
      if (!map.size) return;
      const now = Date.now();
      // poll only a bounded number per tick, stalest first
      const entries = [...map.entries()].sort((a, b) => (a[1].lastSeen || 0) - (b[1].lastSeen || 0));
      for (const [mint, t] of entries.slice(0, 4)) {
        t.lastSeen = now;
        const age = now - t.gradAt;
        // which offsets are due and not yet captured?
        const due = OFFSETS.filter(o => age >= o.ms && !t.done[o.label]);
        if (!due.length) {
          if (age > 3_600_000 + 120_000) map.delete(mint); // done after last offset
          continue;
        }
        try {
          const act = await fetchTokenActivity(mint);
          if (act) {
            const bp = act.trades5m > 0 ? act.buys5m / act.trades5m : "";
            // No price at graduation (the token was never polled before it migrated —
            // 70% of rows on 11-09): anchor to the FIRST post-graduation sample and say so,
            // rather than leaving every pcFromGrad blank.
            let g = getGradPrice(mint);
            if (!g && act.priceUsd > 0) { setGradPriceFallback(mint, act.priceUsd, due[0]?.label); g = act.priceUsd; }
            const pcFromGrad = (g && act.priceUsd) ? ((act.priceUsd - g) / g) * 100 : "";
            for (const o of due) {
              recordGradSnapshot(mint, o.label, {
                price: act.priceUsd, volH1: act.volH1, bp,
                liq: act.liq, pcFromGrad: pcFromGrad === "" ? "" : +pcFromGrad.toFixed(1),
              });
              t.done[o.label] = true;
              // creator dump/survive verdict at the 15m mark
              // Unknown pcFromGrad previously counted as "survived", so every creator's
              // dumpRate read 0.000. No price, no verdict.
              if (o.label === "t+15m" && t.creator && pcFromGrad !== "") {
                recordCreatorEvent(t.creator, pcFromGrad <= -50 ? "dumped" : "survived");
              }
            }
          }
        } catch { /* passive — skip this tick */ }
      }
    }, 8000);
    return () => bgClearInterval(iv);
  }, [enabled, gradTrackRef]);
}

// price at graduation, read back from the discovery store
function getGradPrice(mint) {
  try {
    const db = kvGet("discovery_graduations_v1", null) || {};
    const p = db[mint]?.priceAtGrad;
    return (typeof p === "number" && p > 0) ? p : null;
  } catch { return null; }
}

function usePeakTracker(trackRef, enabled, minReadySec = 75) {
  const readyRef = useRef(minReadySec);
  useEffect(() => { readyRef.current = minReadySec; }, [minReadySec]);
  useEffect(() => {
    if (!enabled) return;
    const MAX_TRACK_S = 900;        // follow each token up to 15 min after sustained
    // EXTENDED horizon, applied ONLY to tokens we actually took profit on. Free-carry
    // needs a 2x/5x/10x ladder against a 24h stop, which 15 min cannot evaluate — but
    // extending every ready token to 24h would multiply the capture for no benefit.
    // Residuals only exist on trades that hit TP, so extend exactly that subset.
    const EXTENDED_TRACK_S = 86400;
    const COLLAPSE_FRAC = 0.3;      // finalize early if price falls below 30% of sustained
    const iv = bgSetInterval(async () => {
      const map = trackRef.current;
      if (!map.size) return;
      const now = Date.now();
      // poll the stalest few each tick to bound API load
      const entries = [...map.entries()].sort((a, b) => (a[1].lastSeen || 0) - (b[1].lastSeen || 0));
      for (const [mint, t] of entries.slice(0, 6)) {
        t.lastSeen = now;
        let price = null;
        try { const act = await fetchTokenActivity(mint); price = act?.priceUsd || null; } catch {}
        if (price && price > t.peakPrice) { t.peakPrice = price; t.peakTime = now; }
        if (price) t.lastPrice = price;

        // ── READY-POINT instrumentation ──────────────────────────────────
        // Capture price at the moment the persistence gate would let us buy, and
        // track the peak from THAT point. This is what sets the real drag threshold:
        // drag_at_ready = how far it ran before we could act;
        // upside_from_ready = what was actually still capturable at entry.
        if (price && !t.readyPrice && now - t.sustainedTime >= readyRef.current * 1000) {
          t.readyPrice = price; t.readyTime = now; t.peakAfterReady = price;
        }
        if (price && t.readyPrice && price > (t.peakAfterReady || 0)) t.peakAfterReady = price;

        if (!t.extendTracking && extendedTrackMints.has(mint)) {
          t.extendTracking = true; t.ladder = t.ladder || {};
          console.warn(`[freecarry] ${t.symbol} extended to 24h tracking (took profit)`);
        }
        // Record when a residual would have hit each ladder rung, measured from the
        // ready price. No trailing stop by design: the slow graduates showed zero MFE
        // for an hour before moving, so any trailing rule would exit during the dead period.
        if (t.extendTracking && price && t.readyPrice > 0) {
          const mult = price / t.readyPrice;
          for (const rung of [2, 5, 10]) {
            if (mult >= rung && !t.ladder[`x${rung}`]) {
              t.ladder[`x${rung}`] = Math.round((now - (t.readyTime || t.startedAt)) / 1000);
              console.warn(`[freecarry] ${t.symbol} hit ${rung}x at +${t.ladder[`x${rung}`]}s`);
            }
          }
        }
        const horizon = t.extendTracking ? EXTENDED_TRACK_S : MAX_TRACK_S;
        const agedOut = now - t.startedAt > horizon * 1000;
        const collapsed = !t.extendTracking && price && price < t.sustainedPrice * COLLAPSE_FRAC;
        if (agedOut || collapsed) {
          const peakPct = t.sustainedPrice > 0 ? ((t.peakPrice - t.sustainedPrice) / t.sustainedPrice) * 100 : 0;
          const ddAfterPeak = t.peakPrice > 0 ? ((t.lastPrice - t.peakPrice) / t.peakPrice) * 100 : 0;
          const dragAtReady = (t.readyPrice && t.sustainedPrice > 0)
            ? ((t.readyPrice - t.sustainedPrice) / t.sustainedPrice) * 100 : null;
          const upsideFromReady = (t.readyPrice > 0 && t.peakAfterReady)
            ? ((t.peakAfterReady - t.readyPrice) / t.readyPrice) * 100 : null;
          recordPeak(mint, t.symbol, {
            peakPct: +peakPct.toFixed(1),
            timeToPeakS: Math.round((t.peakTime - t.sustainedTime) / 1000),
            trackedS: Math.round((now - t.startedAt) / 1000),
            drawdownAfterPeak: +ddAfterPeak.toFixed(1),
            dragAtReady: dragAtReady == null ? null : +dragAtReady.toFixed(1),
            upsideFromReady: upsideFromReady == null ? null : +upsideFromReady.toFixed(1),
            extendedTracked: t.extendTracking ? 1 : 0,
            ladder_x2_s: t.ladder?.x2 ?? "", ladder_x5_s: t.ladder?.x5 ?? "",
            ladder_x10_s: t.ladder?.x10 ?? "",
          });
          map.delete(mint);
        }
      }
    }, 10000);
    return () => bgClearInterval(iv);
  }, [enabled, trackRef]);
}
