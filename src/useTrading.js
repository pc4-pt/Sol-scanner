// ─── useTrading.js ────────────────────────────────────────────────────────────
import { useState, useEffect, useRef, useCallback } from "react";
import { useWallet, useConnection } from "@solana/wallet-adapter-react";
import {
  fetchCurrentPrice, calcPnl, shouldTriggerExit, getSolUsd, fetchTokenActivity, computeTiming,
  computeAdaptiveStopLoss,
  DEFAULT_TRADE_SETTINGS, PRICE_POLL_MS,
} from "./tradingEngine.js";
import { checkTokenSafety } from "./safety.js";
import { pumpPortalTrade, getTokenBalance, getTxSolDelta, getTxTokenDelta, getSolBalance,
         closeTokenAccount, getBondingCurveState, priceImpactPct, maxSizeForImpact } from "./pumpPortal.js";
import { useBurner } from "./burnerWallet.js";
import { startFreeCarry, pollFreeCarry } from "./freeCarry.js";
import { logMilestone, getMilestonePrice } from "./lifecycleLog.js";
import { fireNotification } from "./notifications.js";
import { safeSetItem } from "./storageGuard.js";
import { simulateBuy, simulateSell, PAPER_CFG } from "./paperSim.js";
import { holderSweep, holdToken, releaseToken } from "./holderWatch.js";
import { bgSetInterval, bgClearInterval } from "./bgClock.js";

// ── Storage ───────────────────────────────────────────────────────────────────
const KEYS = {
  positions: "solscanner_positions",
  history:   "solscanner_history",
  settings:  "solscanner_settings",
};
function load(key, fallback) {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; }
  catch { return fallback; }
}
// Settings need special handling: a stored blob from an older build is MISSING every
// field added since, and can hold STALE values for fields whose defaults we've changed
// (e.g. an old uncapped sell ladder). Merge defaults under the stored values so new
// fields appear, then a version gate re-applies the current defaults for the
// exit/entry-stack fields that must not be overridden by stale storage.
const SETTINGS_VERSION = 18;
function loadSettings() {
  const stored = load(KEYS.settings, null);
  if (!stored) return { ...DEFAULT_TRADE_SETTINGS, _v: SETTINGS_VERSION };
  let s = { ...DEFAULT_TRADE_SETTINGS, ...stored };
  if ((stored._v ?? 0) < SETTINGS_VERSION) {
    // migrate: force the safety-critical exit/entry fields back to current defaults,
    // since stale stored values here caused real losses (e.g. -84% fills on the old ladder)
    const forced = ["sellSlippageLadder", "pumpSlippage", "pumpPriorityFee",
      "partialTpEnabled", "partialTpPct", "partialTpFraction",
      "takeProfitPct", "stopLossPct", "trailingActivateAt", "trailDrawdownPct",
      "entryHeadroomEnabled", "maxEntryDragPct", "minSustainedAgeSec",
      "momentumReversalExit", "reversalBpThreshold", "reversalPcThreshold", "reversalMinTrades",
      "graceSec", "reversalGraceSec",
      "earlyStopPct", "earlyStopGraceSec", "maxSustainPcH1", "minSustainPcH1",
      // NOTE: autoExecute is deliberately NOT forced. It was force-disabled once at v10,
      // when the previously-dead toggle became a real buy trigger. Leaving it in this list
      // meant EVERY later version bump silently switched auto-buy back off — which is why
      // trading stopped dead after v12/v13 shipped. The user's choice must persist.
      "autoBuyMinBurnerSOL", "maxConcurrentPositions",
      "autoBuySessionCapSOL", "autoBuyDailyLossKillSOL",
      "minSustainVolH1", "takeProfitPct", "trailingEnabled",
      "pumpSlippage", "minSustainedAgeSec",
      // audited conflicts — must not inherit stale values into the test
      "adaptiveStopLoss", "sellSlippageLadder", "scaleByConfidence",
      "momentumReversalExit", "maxPositions", "stopLossPct", "earlyStopPct",
      "autoBuySessionCapSOL", "reclaimAccountRent", "tpConfirmPolls",
      "verifyTpOnChain", "tpChainTolerancePct", "autoBuyMaxRetries",
      "minDevSol", "maxPriorCount", "curvePollEveryNTicks"];
    for (const k of forced) s[k] = DEFAULT_TRADE_SETTINGS[k];
    s._v = SETTINGS_VERSION;
  }
  return s;
}
function save(key, val) {
  try { safeSetItem(key, JSON.stringify(val), { critical: true }); } catch {}
}

// ── Queue staleness threshold (10 minutes) ────────────────────────────────────
const QUEUE_STALE_MS = 10 * 60 * 1000;

// ── Queue sort ────────────────────────────────────────────────────────────────
const SIGNAL_PRIORITY = {
  "EARLY MOMENTUM": 5,
  "UPTREND":        4,
  "LATE RECOVERY":  3,
  "CONSOLIDATING":  2,
  "TOPPING OUT":    1,
};

export const QUEUE_SORT_OPTIONS = [
  { value: "priority",   label: "Signal Priority" },
  { value: "score",      label: "Score"           },
  { value: "confidence", label: "Confidence"      },
  { value: "newest",     label: "Newest First"    },
  { value: "oldest",     label: "Oldest First"    },
];

export function sortQueue(queue, sortBy) {
  return [...queue].sort((a, b) => {
    const aSig  = SIGNAL_PRIORITY[a.signal?.type] || 0;
    const bSig  = SIGNAL_PRIORITY[b.signal?.type] || 0;
    const aConf = a.signal?.conf || 0;
    const bConf = b.signal?.conf || 0;

    switch (sortBy) {
      case "priority":
        if (bSig !== aSig) return bSig - aSig;
        return (bConf * b.score) - (aConf * a.score);
      case "score":
        return b.score - a.score;
      case "confidence":
        return bConf - aConf;
      case "newest":
        return b.queuedAt - a.queuedAt;
      case "oldest":
        return a.queuedAt - b.queuedAt;
      default:
        return 0;
    }
  });
}

// ── Hook ──────────────────────────────────────────────────────────────────────
export function useTrading() {
  const { publicKey, signTransaction, connected } = useWallet();
  const { connection } = useConnection();

  // Optional burner wallet: when active, it signs locally (no popup) and becomes
  // the effective signer for all trades. Falls back to the connected Phantom wallet.
  const burner = useBurner(connection);
  const effPublicKey     = burner.active ? burner.publicKey     : publicKey;
  const effSignTransaction = burner.active ? burner.signTransaction : signTransaction;
  const effConnected     = burner.active ? !!burner.publicKey   : connected;

  const [settings,      setSettings]  = useState(loadSettings);
  const [queue,         setQueue]     = useState([]);
  const [queueSort,     setQueueSort] = useState("priority");
  const [positions,     setPositions] = useState(() => load(KEYS.positions, []));
  const [history,       setHistory]   = useState(() => load(KEYS.history,   []));
  const [executing,     setExecuting] = useState({});
  const [notifications, setNotifs]   = useState([]);

  const priceMonitorRef   = useRef(null);
  const cooldownRef       = useRef({});
  const queuedAddrsRef    = useRef(new Set());
  const positionAddrsRef  = useRef(new Set(
    positions.filter(p => p.status === "open").map(p => p.tokenAddress)
  ));
  // Always-current refs used inside intervals to avoid stale closures
  const positionsRef      = useRef(positions);
  const autoSellFiringRef = useRef(new Set());
  const tpConfirmRef      = useRef(new Map());   // positionId -> consecutive polls at TP target
  // Curve-derived paper benchmark state (never gates a trade — measurement only)
  const curveTickRef      = useRef(new Map());   // positionId -> monitor tick count
  const curvePeakRef      = useRef(new Map());   // positionId -> peak % from curve prices
  const curveLastRef      = useRef(new Map());   // positionId -> last curve reading
  const partialFiringRef  = useRef(new Set());
  // Synchronous guards against double-fire (state setters are async)
  const buyFiringRef      = useRef(new Set());
  const sellFiringRef     = useRef(new Set());
  // Track consecutive auto-sell failures per position. After 3 failures the
  // position is marked "stuck" and auto-sell stops retrying until user intervenes.
  const sellFailCountRef  = useRef(new Map());
  // First failed exit attempt per position: {at, curvePrice, feedPrice}. Lets the eventual
  // successful sell report how much the delay cost — the most direct measurement of the
  // loss tail escaping the stop (research 2026-09-26c).
  const firstSellTriggerRef = useRef(new Map());
  const sellFailFeeRef      = useRef(new Map());   // positionId -> SOL paid on failed sells
  // Two-scan confirmation: track tokens that showed valid signals on previous scans.
  const candidatesRef     = useRef(new Map());
  // Always-current settings reference (for use in async/interval callbacks)
  const settingsRef       = useRef(settings);
  useEffect(() => { settingsRef.current = settings; }, [settings]);

  // Keep positionsRef current on every render
  useEffect(() => { positionsRef.current = positions; }, [positions]);
  // History ref: closed trades move OUT of positions into history, so the daily-loss
  // kill switch (which used to sum closed POSITIONS) never saw a single loss. It reads
  // this instead, filtered to the current trade mode.
  const historyRef = useRef(history);
  useEffect(() => { historyRef.current = history; }, [history]);

  // Persist to localStorage
  useEffect(() => { save(KEYS.positions, positions); }, [positions]);
  useEffect(() => { save(KEYS.history,   history);   }, [history]);
  useEffect(() => { save(KEYS.settings,  settings);  }, [settings]);

  const updateSettings = useCallback((patch) => {
    setSettings(prev => ({ ...prev, ...patch }));
  }, []);

  // ── Notifications ─────────────────────────────────────────────────────────
  const notify = useCallback((msg, type = "info") => {
    const n = { id: Date.now() + Math.random(), msg, type, ts: new Date().toLocaleTimeString() };
    setNotifs(prev => [n, ...prev].slice(0, 20));
  }, []);

  const dismissNotif = useCallback((id) => {
    setNotifs(prev => prev.filter(n => n.id !== id));
  }, []);

  // ── Queue: add ────────────────────────────────────────────────────────────
  // Compute confidence-scaled stake. Confidence 50 → 75% of base, 100 → 100%.
  // Floor 50%, so even lowest-confidence trades get half stake.
  const scaledStake = useCallback((conf) => {
    if (!settings.scaleByConfidence) return settings.stakeSOL;
    const mult = 0.5 + Math.min(1, (conf || 0) / 100) * 0.5;
    return Math.round(settings.stakeSOL * mult * 1000) / 1000;
  }, [settings.scaleByConfidence, settings.stakeSOL]);

  const addToQueue = useCallback((token, signal, safetyReport = null) => {
    const addr     = token.baseToken?.address;
    const pairAddr = token.pairAddress;
    if (!addr || !pairAddr) return;

    const last = cooldownRef.current[addr];
    if (last && Date.now() - last < settings.cooldownMinutes * 60000) return;

    if (queuedAddrsRef.current.has(pairAddr)) return;
    if (positionAddrsRef.current.has(addr))   return;

    queuedAddrsRef.current.add(pairAddr);

    const stake = scaledStake(signal?.conf);

    const entry = {
      id:            `q_${Date.now()}_${Math.random().toString(36).slice(2,6)}`,
      pairAddress:   pairAddr,
      tokenAddress:  addr,
      symbol:        token.baseToken?.symbol || "?",
      name:          token.baseToken?.name   || "",
      priceUsd:      parseFloat(token.priceUsd || 0),
      initPriceUsd:  parseFloat(token.priceUsd || 0),
      score:         token._score || 0,
      signal,
      safety:        safetyReport,                       // RugCheck summary (may be null)
      dexUrl:        `https://dexscreener.com/solana/${pairAddr}`,
      pairAddressReal: token._pairAddress || null,   // real DEX pair for charts/activity
      activity:      token._activity || null,        // live 5m activity (launch items)
      trend:         [],                             // ring buffer of recent samples for trend
      queuedAt:      Date.now(),
      lastUpdated:   Date.now(),
      degradeCount:  0,
      stakeSOL:      stake,
      baseStakeSOL:  settings.stakeSOL,
      takeProfitPct: settings.takeProfitPct,
      stopLossPct:   settings.stopLossPct,
    };

    setQueue(prev => {
      if (prev.some(q => q.pairAddress === pairAddr)) {
        queuedAddrsRef.current.delete(pairAddr);
        return prev;
      }
      const stakeNote = settings.scaleByConfidence && stake !== settings.stakeSOL
        ? ` · ${stake} SOL (${signal?.conf || 0}% conf scaled)`
        : "";
      const safetyNote = safetyReport
        ? ` · risk ${safetyReport.scoreNorm}/100`
        : "";
      notify(`${entry.symbol} added to queue (score ${entry.score})${stakeNote}${safetyNote}`, "queue");

      // ── External notification (browser push / sound / Telegram) ──────────
      // Only fire for signals at or above the user's minimum notification confidence,
      // so low-quality signals don't generate noise.
      const minConf = settingsRef.current.notifyMinConf ?? 75;
      if ((signal?.conf || 0) >= minConf) {
        fireNotification({
          kind: "queue",
          title: `🎯 ${entry.symbol} queued`,
          body:  `${signal?.type} · ${signal?.conf}% conf · score ${entry.score}${safetyNote}`,
          settings: settingsRef.current,
        });
      }

      return [entry, ...prev].slice(0, 20);
    });
  }, [settings, notify, scaledStake]);

  // ── Queue: remove ─────────────────────────────────────────────────────────
  const removeFromQueue = useCallback((id) => {
    setQueue(prev => {
      const item = prev.find(q => q.id === id);
      if (item) queuedAddrsRef.current.delete(item.pairAddress);
      return prev.filter(q => q.id !== id);
    });
  }, []);

  const updateQueueItem = useCallback((id, patch) => {
    setQueue(prev => prev.map(q => q.id === id ? { ...q, ...patch } : q));
  }, []);

  // ── Clear entire queue ────────────────────────────────────────────────────
  const clearQueue = useCallback(() => {
    queuedAddrsRef.current.clear();
    candidatesRef.current.clear();
    setQueue([]);
    notify("Queue cleared", "info");
  }, [notify]);

  // ── Retry a stuck position (clears the stuck flag, resets fail counter) ───
  const retryPosition = useCallback((positionId) => {
    sellFailCountRef.current.delete(positionId);
    setPositions(prev => prev.map(p =>
      p.id === positionId ? { ...p, stuck: false, stuckReason: null } : p
    ));
    notify("Position un-stuck — auto-sell will retry on next exit signal", "info");
  }, [notify]);

  // ── Abandon a stuck position (mark closed locally without on-chain sell) ──
  // Use this when the token genuinely can't be sold (honeypot, dead liquidity).
  // The position moves to history with exitReason "ABANDONED" and pnl = -100%
  // (full loss assumed, since you can't extract the tokens). If you later sell
  // the tokens manually via Jupiter, the history won't auto-update.
  const abandonPosition = useCallback((positionId) => {
    const pos = positionsRef.current.find(p => p.id === positionId);
    if (!pos) return;
    sellFailCountRef.current.delete(positionId);
    autoSellFiringRef.current.delete(positionId);
    tpConfirmRef.current.delete(positionId);
    curveTickRef.current.delete(positionId);
    curvePeakRef.current.delete(positionId);
    curveLastRef.current.delete(positionId);
    positionAddrsRef.current.delete(pos.tokenAddress);

    const closed = {
      ...pos,
      status:     "closed",
      exitReason: "ABANDONED",
      exitPrice:  pos.currentPrice || pos.entryPrice,
      exitTx:     null,
      closedAt:   Date.now(),
      solReceived: 0,
      pnlSol:     -Math.abs(pos.solSpent || 0),
      pnlPct:     -100,
    };

    setPositions(prev => prev.filter(p => p.id !== positionId));
    setHistory(prev => [closed, ...prev].slice(0, 100));
    notify(`${pos.symbol} abandoned — marked as -100% loss. Sell manually via jup.ag if possible.`, "warn");
  }, [notify]);

  // ── Execute buy ───────────────────────────────────────────────────────────
  const executeBuy = useCallback(async (queueItem) => {
    // PAPER MODE: identical pipeline, simulated fill. Decided per buy from settings;
    // the position then carries its own flag, so its exits route correctly even if the
    // mode is switched while it is open.
    const paper = (settings.tradeMode ?? "paper") === "paper";
    const tradeMode = paper ? "paper" : "live";
    if (!paper && (!effConnected || !effPublicKey || !effSignTransaction)) {
      // This returns BEFORE the try block, so it never reached the buy_failed logging —
      // which is why the failed-buy capture read zero despite real wallet failures.
      // The item deliberately stays queued: it is retryable once the wallet is back.
      logMilestone(queueItem.tokenAddress, queueItem.symbol, "buy_failed", {
        price: queueItem.priceUsd ?? "",
        buy_failed: 1, buy_fail_reason: "wallet_not_connected", buy_fail_stage: "pre_signer", trade_mode: tradeMode,
      });
      console.warn(`[buyfail] ${queueItem.symbol} — wallet not connected (stays queued)`);
      notify("Wallet not connected — please connect Phantom or Solflare", "error");
      return false;
    }

    // Synchronous double-fire guard — state setters are async and won't block
    // a second invocation within the same tick.
    if (buyFiringRef.current.has(queueItem.id)) {
      console.warn("[executeBuy] already firing for", queueItem.id);
      return false;
    }
    buyFiringRef.current.add(queueItem.id);

    const openCount = positions.filter(p => p.status === "open").length;
    if (openCount >= settings.maxPositions) {
      notify(`Max positions (${settings.maxPositions}) reached`, "warn");
      buyFiringRef.current.delete(queueItem.id);
      return false;   // nothing spent
    }

    setExecuting(prev => ({ ...prev, [queueItem.id]: true }));

    notify(`Getting quote for ${queueItem.symbol}…`, "info");

    let decisionPriceUsd = null, curveState = null, curveImpact = null;
    try {
      // ── Native bonding-curve execution via PumpPortal (sole path) ─────────
      // The old Jupiter round-trip guard is gone: it checked Jupiter routability,
      // which we no longer use, and would false-block curve tokens. Pump.fun curve
      // tokens are inherently sellable back to the curve, so the exit is the guard.
      const solUsd    = await getSolUsd();

      // ── BUY-TIME ENTRY GATES (pcH1 ceiling + headroom) ───────────────────
      // One activity fetch feeds both checks. CONSERVATIVE ON MISSING DATA: if we can't
      // get a live price we SKIP the buy — the old gate silently ALLOWED the buy when the
      // price fetch failed, which is how MDUDAS (76% drag) slipped through and lost -88%.
      // Drag is measured against BOTH the sustained trigger AND the queued price, taking
      // the larger — so a run-up before OR after queueing is caught.
      // NOTE: declared where the CATCH can also see them. Previously these were inside
      // the try, so the failed-buy handler threw a ReferenceError and silently wrote
      // nothing — which is why the first batch captured zero failed buys.
      decisionPriceUsd = null;
      curveState = null; curveImpact = null;
      {
        let actNow = null;
        try { actNow = await fetchTokenActivity(queueItem.tokenAddress); } catch { /* handled below */ }
        // Read REAL reserves from the bonding curve. DexScreener reports no liquidity for
        // fresh curve tokens (f_liqSol has been empty throughout), and any mcap/FDV field
        // is virtual-reserve derived and cannot be trusted for sizing.
        try {
          curveState = await getBondingCurveState(connection, queueItem.tokenAddress);
          if (curveState) {
            curveImpact = priceImpactPct(curveState, queueItem.stakeSOL ?? settings.stakeSOL ?? 0.1);
            console.warn(`[curve] ${queueItem.symbol} realSOL=${curveState.realSolReserves.toFixed(3)} `
              + `virtSOL=${curveState.virtualSolReserves.toFixed(2)} complete=${curveState.complete} `
              + `impact@stake=${curveImpact != null ? curveImpact.toFixed(2)+"%" : "?"} `
              + `maxSize@5%=${(maxSizeForImpact(curveState, 5) || 0).toFixed(2)} SOL`);
          }
        } catch { /* non-fatal — curve read is instrumentation, not a gate */ }
        const livePrice = actNow?.priceUsd || null;
        decisionPriceUsd = livePrice;
        const pcH1now   = actNow?.priceChangeH1;

        // pcH1 ceiling (exhausted-pump guard)
        if ((settings.maxSustainPcH1 ?? 100) > 0 && pcH1now != null
            && pcH1now > (settings.maxSustainPcH1 ?? 100)) {
          notify(`✕ ${queueItem.symbol} skipped — +${pcH1now.toFixed(0)}% on the hour `
            + `(max ${settings.maxSustainPcH1 ?? 100}%); exhausted pump`, "warn");
          logMilestone(queueItem.tokenAddress, queueItem.symbol, "skipped_pch1", { price: queueItem.priceUsd });
          setQueue(prev => prev.filter(q => q.id !== queueItem.id));
          setExecuting(prev => ({ ...prev, [queueItem.id]: false }));
          buyFiringRef.current.delete(queueItem.id);
          return false;   // nothing spent
        }

        // headroom / drag gate — measures the run-up between QUEUE and EXECUTION (the real
        // execution risk: a token spiking in the seconds before the buy lands, as MDUDAS did).
        // NOT measured against the "sustained" milestone: that price is now ~75s stale (the
        // sustained-gate hold), so the token has legitimately climbed above it — that run-up
        // is the momentum we're SELECTING for, not a reason to skip. Over-extension on the
        // hour is handled separately by the pcH1 ceiling above.
        if (settings.entryHeadroomEnabled ?? true) {
          const maxDrag = settings.maxEntryDragPct ?? 40;
          const queuedPrice = queueItem.priceUsd || null;
          if (!livePrice) {
            // Can't verify we're not buying a spike → skip, don't gamble.
            notify(`✕ ${queueItem.symbol} skipped — no live price to verify entry (safety)`, "warn");
            logMilestone(queueItem.tokenAddress, queueItem.symbol, "skipped_noprice", {});
            setQueue(prev => prev.filter(q => q.id !== queueItem.id));
            setExecuting(prev => ({ ...prev, [queueItem.id]: false }));
            buyFiringRef.current.delete(queueItem.id);
            return false;   // nothing spent
          }
          const drag = queuedPrice > 0 ? ((livePrice - queuedPrice) / queuedPrice) * 100 : 0;
          if (drag > maxDrag) {
            notify(`✕ ${queueItem.symbol} skipped — spiked +${drag.toFixed(0)}% since queued `
              + `(max ${maxDrag}%); buying into a spike`, "warn");
            logMilestone(queueItem.tokenAddress, queueItem.symbol, "skipped_drag", { price: livePrice });
            setQueue(prev => prev.filter(q => q.id !== queueItem.id));
            setExecuting(prev => ({ ...prev, [queueItem.id]: false }));
            buyFiringRef.current.delete(queueItem.id);
            return false;   // nothing spent
          }
        }
      }

      const decisionCurve = (curveState && curveState.virtualTokenReserves > 0)
        ? curveState.virtualSolReserves / curveState.virtualTokenReserves : null;
      const sim = paper ? await simulateBuy({
        connection, getBondingCurveState, mint: queueItem.tokenAddress,
        stakeSOL: queueItem.stakeSOL ?? settings.stakeSOL ?? 0.1,
        slippagePct: settings.pumpSlippage ?? 5, decisionCurve,
      }) : null;
      const { sig, confirmed, err } = paper ? sim : await pumpPortalTrade({
        publicKey:       effPublicKey.toBase58(),
        action:          "buy",
        mint:            queueItem.tokenAddress,
        amount:          queueItem.stakeSOL,
        denominatedInSol: true,
        slippage:        settings.pumpSlippage ?? 15,
        priorityFee:     settings.pumpPriorityFee ?? 0.0001,
        pool:            "auto",
        signTransaction: effSignTransaction,
        connection,
      });
      if (!confirmed) {
        // Unconfirmed / timed out. Nothing was spent and the item deliberately stays
        // queued so it can be retried. This path previously returned undefined, which
        // the auto-buy driver read as success — charging the session budget for a trade
        // that never happened, and marking it permanently attempted so it never retried.
        const slipFail = /slippage|6003|6002|0x1771/i.test(String(err || ""));
        logMilestone(queueItem.tokenAddress, queueItem.symbol, "buy_failed", {
          price: decisionPriceUsd ?? queueItem.priceUsd ?? "",
          buy_failed: 1, buy_fail_stage: "unconfirmed",
          buy_fail_reason: slipFail ? "slippage_exceeded" : String(err || "timeout").slice(0, 120),
          buy_fail_slippage_pct: settings.pumpSlippage ?? 5,
          trade_mode: tradeMode,
          sim_fill_move_pct: sim?.sim_fill_move_pct ?? "",
        });
        console.warn(`[buyfail] ${queueItem.symbol} unconfirmed — ${slipFail ? "SLIPPAGE EXCEEDED" : (err || "timeout")}`);
        // A tx that LANDED and failed on-chain (e.g. slippage) still paid base + priority
        // fee. That cost never reaches pnlPct, so record it for the futility rule
        // (research 2026-09-26b, amendment 4). Fire-and-forget: getTxSolDelta retries for
        // ~15s and a dropped tx returns null, which must not hold up the retry.
        if (sig && !paper) {
          const mint = queueItem.tokenAddress, sym = queueItem.symbol;
          getTxSolDelta(connection, sig, effPublicKey).then(d => {
            if (d != null && d < 0) logMilestone(mint, sym, "buy_fail_fee", {
              buy_fail_fee_sol: +(-d).toFixed(6), buy_fail_sig: sig });
          }).catch(() => {});
        }
        notify(`✕ ${queueItem.symbol} buy not confirmed (${err || "timeout"}) — will retry`, "warn");
        setExecuting(prev => ({ ...prev, [queueItem.id]: false }));
        buyFiringRef.current.delete(queueItem.id);
        return false;
      }

      // Measure the ACTUAL fill from the confirmed tx (captures curve slippage + fees)
      // Prefer the tx's own token delta (settlement-safe); fall back to a balance read.
      let tokensReceived, actualSolSpent;
      if (paper) {
        tokensReceived = sim.tokensReceived;
        actualSolSpent = sim.actualSolSpent;
      } else {
        tokensReceived = await getTxTokenDelta(connection, sig, effPublicKey, queueItem.tokenAddress);
        if (!(tokensReceived > 0)) {
          tokensReceived = await getTokenBalance(connection, effPublicKey, queueItem.tokenAddress);
        }
        const solDelta = await getTxSolDelta(connection, sig, effPublicKey);   // negative on a buy
        actualSolSpent = (solDelta != null && solDelta < 0) ? -solDelta : queueItem.stakeSOL;
      }
      const inAmountSol = actualSolSpent;
      const outAmount   = tokensReceived;
      const priceImpact = 0;

      // Compute adaptive stop loss based on the entry signal's volatility.
      // The user's configured SL is treated as a FLOOR — we only widen for volatile tokens.
      const entryVol = queueItem.signal?.volatility || 0;
      const adaptiveSL = settings.adaptiveStopLoss
        ? computeAdaptiveStopLoss(entryVol, queueItem.stopLossPct)
        : queueItem.stopLossPct;

      // Entry price from the ACTUAL fill: SOL spent × SOL/USD ÷ tokens received.
      // This is the true average curve price (incl. slippage), so realised P&L is
      // measured against what you actually paid — the point of Step 2. Falls back to
      // the DexScreener/seeded price if the balance reads didn't return.
      let entryPrice = queueItem.priceUsd || 0;
      if (outAmount > 0 && solUsd > 0) {
        const derived = (actualSolSpent * solUsd) / outAmount;
        // SANITY GUARD: a bad token read makes `derived` wildly high, which then biases
        // every live P&L reading negative and early-stops healthy trades. Real curve
        // slippage can't plausibly exceed the authorised slippage by much, so if the
        // derived price is far above what we decided at, distrust it and use the
        // decision price instead — and say so loudly rather than trading on bad data.
        // TWO-SIDED guard. The original only caught entryPrice ABOVE the decision price.
        // A derived price far BELOW it is equally wrong and more insidious: realised P&L
        // is SOL-based so it looks fine, but peakPnlPct is computed off entryPrice and
        // gets inflated. PVE recorded -72% entry slip and a fake +260% peak, which is
        // exactly the number we use to judge entry quality. Reject both directions.
        const tol = (settings.pumpSlippage ?? 15) * 2 + 20;   // generous ceiling, in %
        const devPct = decisionPriceUsd ? ((derived - decisionPriceUsd) / decisionPriceUsd) * 100 : 0;
        if (decisionPriceUsd && devPct < -tol) {
          console.warn(`[execcost] ${queueItem.symbol} derived entry price ${devPct.toFixed(0)}% `
            + `BELOW decision price — implausible (would inflate peak). `
            + `Using decision price as basis.`);
          entryPrice = decisionPriceUsd;
        } else if (decisionPriceUsd && devPct > tol) {
          console.warn(`[execcost] ${queueItem.symbol} derived entry price ${devPct.toFixed(0)}% `
            + `above decision price — implausible, likely a short token read `
            + `(tokens=${outAmount}). Using decision price as basis.`);
          entryPrice = decisionPriceUsd;
        } else {
          entryPrice = derived;
        }
      } else {
        try { const live = await fetchCurrentPrice(queueItem.tokenAddress); if (live) entryPrice = live; }
        catch { /* keep seeded price */ }
      }

      const position = {
        id:             `pos_${Date.now()}`,
        pairAddress:    queueItem.pairAddress,
        tokenAddress:   queueItem.tokenAddress,
        symbol:         queueItem.symbol,
        name:           queueItem.name,
        entryPrice:     entryPrice,
        currentPrice:   entryPrice,
        solSpent:       inAmountSol,
        tokensReceived: outAmount,
        takeProfitPct:  queueItem.takeProfitPct,
        stopLossPct:    adaptiveSL,
        configuredSL:   queueItem.stopLossPct,    // original setting for reference
        entryVolatility:entryVol,                  // for display
        status:         "open",
        paper,
        _hw: (holdToken(queueItem.tokenAddress), 1),  // keep the holder watch running while open                                     // true = simulated fill, never touches the wallet
        entryTx:        sig,
        entrySignal:    queueItem.signal,
        score:          queueItem.score,
        dexUrl:         queueItem.dexUrl,
        openedAt:       Date.now(),
        pnlPct:         0,
        pnlSol:         0,
        peakPnlPct:     0,                         // tracked over time for break-even SL
        // ON-CHAIN reference price at entry, in SOL per token, from the bonding curve's
        // virtual reserves. DexScreener's polled price produces spike prints that a
        // take-profit then fires on: recorded peak correlates -0.89 with exit slip, and
        // confirming the target over 2 polls did NOT help because the bad print persists.
        // Comparing curve-to-curve is exact, needs no USD conversion, and cannot spike.
        entryCurvePrice: (curveState && curveState.virtualTokenReserves > 0)
          ? curveState.virtualSolReserves / curveState.virtualTokenReserves : null,
      };

      positionAddrsRef.current.add(queueItem.tokenAddress);
      queuedAddrsRef.current.delete(queueItem.pairAddress);
      cooldownRef.current[queueItem.tokenAddress] = Date.now();

      setPositions(prev => [position, ...prev]);
      setQueue(prev => prev.filter(q => q.id !== queueItem.id));
      // ── EXECUTION COST INSTRUMENT ────────────────────────────────────────
      // The whole strategy question is where the ~15 points between paper edge and
      // realised P&L go. Measure it directly: the price we DECIDED on vs the price we
      // actually FILLED at, plus the SOL the curve/fees took beyond the intended stake.
      const entrySlipPct = (decisionPriceUsd && entryPrice)
        ? ((entryPrice - decisionPriceUsd) / decisionPriceUsd) * 100 : null;
      const feeSol = (queueItem.stakeSOL != null) ? (actualSolSpent - queueItem.stakeSOL) : null;
      if (entrySlipPct != null) {
        console.warn(`[execcost] ${queueItem.symbol} entry slip ${entrySlipPct >= 0 ? "+" : ""}`
          + `${entrySlipPct.toFixed(1)}% (decided ${decisionPriceUsd.toExponential(3)} → `
          + `filled ${entryPrice.toExponential(3)})`
          + (feeSol != null ? ` · SOL over stake ${feeSol >= 0 ? "+" : ""}${feeSol.toFixed(4)}` : ""));
      }
      logMilestone(queueItem.tokenAddress, queueItem.symbol, "bought", {
        entryPrice, price: entryPrice,
        // real bonding-curve state — the trustworthy liquidity measure
        curve_real_sol:   curveState ? +curveState.realSolReserves.toFixed(4) : "",
        curve_virt_sol:   curveState ? +curveState.virtualSolReserves.toFixed(4) : "",
        curve_complete:   curveState ? (curveState.complete ? 1 : 0) : "",
        curve_impact_pct: curveImpact != null ? +curveImpact.toFixed(3) : "",
        curve_max_size_5pct: curveState ? +(maxSizeForImpact(curveState, 5) || 0).toFixed(3) : "",
        decisionPrice: decisionPriceUsd ?? "",
        entry_slip_pct: entrySlipPct != null ? +entrySlipPct.toFixed(2) : "",
        sol_spent: +actualSolSpent.toFixed(6),
        sol_over_stake: feeSol != null ? +feeSol.toFixed(6) : "",
        trade_mode: tradeMode,
        sim_venue: sim?.sim_venue ?? "",
        sim_fill_move_pct: sim?.sim_fill_move_pct ?? "",
      });

      const slNote = adaptiveSL !== queueItem.stopLossPct
        ? ` · SL widened to ${adaptiveSL}% (volatility ${entryVol.toFixed(0)})`
        : "";
      notify(`✓ ${paper ? "PAPER bought" : "Bought"} ${queueItem.symbol} · ${inAmountSol.toFixed(4)} SOL${slNote} · ${paper ? "simulated" : `tx ${sig.slice(0,8)}…`}`, "success");
      fireNotification({
        kind: "fill",
        title: `✓ Bought ${queueItem.symbol}`,
        body:  `${inAmountSol} SOL · impact ${priceImpact.toFixed(2)}% · TP ${queueItem.takeProfitPct}% / SL ${adaptiveSL}%`,
        settings: settingsRef.current,
      });

    } catch (err) {
      const msg = err?.message || String(err);
      // FAILED-BUY CAPTURE. Previously invisible: only successful buys reached the
      // lifecycle log, so the trade record was survivorship-biased. This matters
      // specifically because slippage is capped at 5% — the tokens most likely to blow
      // through that cap are the FASTEST movers, i.e. the ones we most want. Without
      // this we cannot tell a healthy filter from one whose best picks all fail to fill.
      // (Slippage-exceeded is the single largest failure class on Solana overall:
      // 51% of all failures, ~20% of all transactions — Alizadeh & Khabbazian 2025.)
      const slipFail = /slippage|6003|6002|0x1771/i.test(msg);
      logMilestone(queueItem.tokenAddress, queueItem.symbol, "buy_failed", {
        price: decisionPriceUsd ?? queueItem.priceUsd ?? "",
        buy_failed: 1,
        buy_fail_reason: slipFail ? "slippage_exceeded" : msg.slice(0, 120),
        buy_fail_slippage_pct: settings.pumpSlippage ?? 5,
        trade_mode: tradeMode,
      });
      console.warn(`[buyfail] ${queueItem.symbol} — ${slipFail ? "SLIPPAGE EXCEEDED" : "other"}: ${msg.slice(0,100)}`);
      notify(`Buy failed: ${msg}`, "error");
      console.error("[executeBuy]", err);
      fireNotification({
        kind: "error",
        title: `✗ Buy failed: ${queueItem.symbol}`,
        body:  msg.slice(0, 200),
        settings: settingsRef.current,
      });
    } finally {
      setExecuting(prev => ({ ...prev, [queueItem.id]: false }));
      buyFiringRef.current.delete(queueItem.id);
    }
  }, [effConnected, effPublicKey, effSignTransaction, connection, positions, settings, notify]);
  // NOTE: the success path falls through and returns undefined; the auto-buy driver
  // treats anything other than an explicit `false` as a fill. Kept as-is deliberately.

  // ── AUTO-BUY DRIVER ────────────────────────────────────────────────────────
  // When autoExecute is ON, automatically buy newly-queued tokens — but only through a
  // stack of hard safety rails. Every rail is a REASON NOT to buy; all must pass. The
  // existing entry gates (drag / pcH1 / headroom) still run inside executeBuy, so
  // automation never bypasses the filters — it only removes the manual click.
  const autoBuyAttemptedRef = useRef(new Set());   // queue ids we've already auto-fired
  const autoBuySpentRef     = useRef(0);           // SOL spent by auto-buy this session
  const autoBuyHaltedRef    = useRef(false);       // kill-switch latch
  const autoBuyBusyRef      = useRef(false);       // one auto-buy at a time
  const autoBuyFailCountRef = useRef(new Map());   // queueId -> consecutive failed attempts
  useEffect(() => {
    if (!(settings.autoExecute ?? false)) return;
    const paperMode = (settings.tradeMode ?? "paper") === "paper";
    if (!paperMode && (!effConnected || !effPublicKey || !effSignTransaction)) return;
    if (autoBuyBusyRef.current) return;
    if (autoBuyHaltedRef.current) return;

    // find the oldest queued item we haven't auto-attempted yet
    const candidate = [...queue].reverse().find(q => !autoBuyAttemptedRef.current.has(q.id));
    if (!candidate) return;

    autoBuyBusyRef.current = true;
    (async () => {
      try {
        const s = settingsRef.current;
        const stake = candidate.stakeSOL ?? s.stakeSOL ?? 0.1;

        // RAIL 1 — max concurrent open positions
        const openCount = positionsRef.current.filter(p => p.status === "open").length;
        if (openCount >= (s.maxConcurrentPositions ?? 3)) {
          return; // leave it queued; a manual buy is still possible
        }

        // RAIL 2 — daily-loss kill switch (realised losses since local midnight)
        const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
        // Same-mode trades only: paper losses must not halt live trading, or vice versa.
        const todayPnl = (historyRef.current || [])
          .filter(p => !!p.paper === paperMode && (p.closedAt || 0) >= midnight.getTime())
          .reduce((a, p) => a + (p.pnlSol || 0), 0);
        if (todayPnl <= -Math.abs(s.autoBuyDailyLossKillSOL ?? 0.3)) {
          if (!autoBuyHaltedRef.current) {
            autoBuyHaltedRef.current = true;
            notify(`⛔ Auto-buy HALTED — daily loss ${todayPnl.toFixed(3)} SOL hit kill switch. `
              + `Toggle auto-execute off/on to resume.`, "error");
          }
          return;
        }

        // RAIL 3 — per-session spend cap (paper has its own, larger cap: it spends nothing,
        // but an unbounded paper run would make the session cap untestable)
        const cap = paperMode ? (s.paperSessionCapSOL ?? 50) : (s.autoBuySessionCapSOL ?? 0.5);
        if (autoBuySpentRef.current + stake > cap) {
          notify(`Auto-buy paused — ${paperMode ? "paper " : ""}session cap ${cap} SOL reached `
            + `(spent ${autoBuySpentRef.current.toFixed(3)}).`, "warn");
          autoBuyHaltedRef.current = true;
          return;
        }

        // RAIL 4 — burner balance floor (live only: paper never touches the wallet)
        let bal = paperMode ? Infinity : null;
        if (!paperMode) { try { bal = await getSolBalance(connection, effPublicKey); } catch { /* treat as unknown */ } }
        const floor = s.autoBuyMinBurnerSOL ?? 0.05;
        if (bal == null) {
          notify(`Auto-buy skipped ${candidate.symbol} — can't read burner balance (safety)`, "warn");
          autoBuyAttemptedRef.current.add(candidate.id);
          return;
        }
        if (bal - stake < floor) {
          notify(`Auto-buy stopped — burner ${bal.toFixed(3)} SOL would drop below floor `
            + `${floor} SOL. Fund the burner or lower the floor to continue.`, "warn");
          autoBuyHaltedRef.current = true;
          return;
        }

        // All rails passed — fire the real buy (executeBuy still runs the entry gates).
        // Mark attempted BEFORE firing so we can't double-fire, but do NOT consume the
        // session budget yet — a failed buy spends nothing, and counting it would burn
        // the cap on trades that never happened. Budget is charged on success below.
        autoBuyAttemptedRef.current.add(candidate.id);
        notify(`🤖 ${paperMode ? "PAPER " : ""}Auto-buying ${candidate.symbol} (${stake} SOL) — `
          + `${openCount + 1}/${s.maxConcurrentPositions ?? 3} slots, `
          + `${autoBuySpentRef.current.toFixed(3)}/${s.autoBuySessionCapSOL ?? 0.5} SOL session`, "info");
        const ok = await executeBuy(candidate);
        if (ok === false) {
          // Buy did not execute (wallet down, timeout, gate). Nothing was spent, so
          // release the attempt latch and let it retry on a later tick — up to a few
          // times, so a persistent failure can't loop forever.
          const tries = (autoBuyFailCountRef.current.get(candidate.id) || 0) + 1;
          autoBuyFailCountRef.current.set(candidate.id, tries);
          // Only retry if the item is STILL queued. Deliberate gate skips (pcH1 ceiling,
          // drag, no-price) remove it from the queue — those must never be retried.
          const stillQueued = queue.some(q => q.id === candidate.id);
          if (stillQueued && tries < (s.autoBuyMaxRetries ?? 3)) {
            autoBuyAttemptedRef.current.delete(candidate.id);
            console.warn(`[autoBuy] ${candidate.symbol} failed (${tries}/${s.autoBuyMaxRetries ?? 3}) — will retry`);
          } else {
            console.warn(`[autoBuy] ${candidate.symbol} failed ${tries}x — giving up, leaving queued`);
          }
        } else {
          autoBuySpentRef.current += stake;   // charge the budget only on a real fill
        }
      } catch (e) {
        console.warn("[autoBuy] driver error", e);
      } finally {
        autoBuyBusyRef.current = false;
      }
    })();
  }, [queue, settings.autoExecute, settings.tradeMode, effConnected, effPublicKey, effSignTransaction, connection, executeBuy, notify]);

  // Reset the session spend / kill-switch latch whenever auto-execute is toggled OFF→ON,
  // or the trade mode changes (paper and live budgets must never share a counter).
  useEffect(() => {
    if (settings.autoExecute) {
      autoBuySpentRef.current = 0;
      autoBuyHaltedRef.current = false;
    }
  }, [settings.autoExecute, settings.tradeMode]);


  // ── Execute sell ──────────────────────────────────────────────────────────
  // ── Native sell with escalating slippage ──────────────────────────────────
  // These tokens move fast; a fixed 15% slippage fails on-chain mid-drop. Escalate
  // like the old Jupiter path did, so an exit isn't abandoned because price moved.
  const nativeSell = useCallback(async (mint, amountStr) => {
    const ladder = settings.sellSlippageLadder ?? [15, 25];
    // Escalate slippage WITHIN a pool only when the failure is slippage-related.
    // Any other failure (a 400 request rejection, or on-chain 6005) means this pool
    // can't fill the sell regardless of slippage — most often because the token
    // GRADUATED and its liquidity moved to Raydium. In that case, move to the next
    // pool. A graduated token rejects on the curve either as a request-time 400 or an
    // on-chain 6005, so we can't rely on 6005 alone — anything non-slippage advances.
    const isSlippage = (err) => typeof err === "string" &&
      (err.includes("6003") || err.includes("6002") || err.toLowerCase().includes("slippage"));
    let last = null;
    const attempts = [];
    // Graduated pump.fun tokens migrate to PumpSwap (pump-amm) by default since Mar 2025,
    // NOT Raydium — so a graduated token must be sold on pump-amm. "auto" SHOULD route
    // there, but has been returning 400 on some graduated tokens, so we fall through
    // explicit venues: PumpSwap first (where graduated liquidity actually lives), then
    // Raydium/its CPMM variant, in case a token routed elsewhere.
    for (const pool of ["auto", "pump-amm", "raydium", "raydium-cpmm"]) {
      for (const slip of ladder) {
        const r = await pumpPortalTrade({
          publicKey:        effPublicKey.toBase58(),
          action:           "sell",
          mint,
          amount:           amountStr,
          denominatedInSol: false,
          slippage:         slip,
          priorityFee:      settings.pumpPriorityFee ?? 0.0001,
          pool,
          signTransaction:  effSignTransaction,
          connection,
        });
        last = { ...r, slippageUsed: slip, poolUsed: pool };
        if (r.confirmed) return last;
        attempts.push(`${pool}@${slip}:${(r.err || "?").slice(0, 40)}`);
        if (!isSlippage(r.err)) break;   // won't improve with more slippage → next pool
      }
    }
    return { ...(last || {}), confirmed: false,
             err: last?.err || "no attempt made", attempts: attempts.join(" | ") };
  }, [effPublicKey, effSignTransaction, connection, settings]);

  const executeSell = useCallback(async (position, reason = "MANUAL") => {
    const paper = !!position.paper;
    const tradeMode = paper ? "paper" : "live";
    if (!paper && (!effConnected || !effPublicKey || !effSignTransaction)) {
      notify("Wallet not connected", "error");
      return;
    }
    // Native sell is "100% of holdings" — no recorded token amount needed.

    // Synchronous double-fire guard
    if (sellFiringRef.current.has(position.id)) {
      console.warn("[executeSell] already firing for", position.id);
      return;
    }
    sellFiringRef.current.add(position.id);
    // EXIT-COST INSTRUMENT: stamp the moment and price the exit DECISION was made, so we
    // can compare it against what actually settled. A TAKE_PROFIT that triggers at +15%
    // and lands negative means the gap between trigger and fill ate the trade — and that
    // is a latency/slippage problem, not something a threshold change can fix.
    const triggerAt    = Date.now();
    const triggerPrice = position.currentPrice || null;
    // Curve price AT THE TRIGGER — the clean counterpart to triggerPrice. Comparing
    // curve-entry to curve-exit gives a paper return with no feed contamination, which
    // is what separates "the signal was wrong" from "the execution was wrong".
    let triggerCurvePrice = null, triggerCurvePct = null, triggerRealSol = null;
    if (position.entryCurvePrice > 0) {
      try {
        const cs = await getBondingCurveState(connection, position.tokenAddress);
        if (cs && cs.virtualTokenReserves > 0) {
          triggerCurvePrice = cs.virtualSolReserves / cs.virtualTokenReserves;
          triggerRealSol = cs.realSolReserves;
          triggerCurvePct = ((triggerCurvePrice - position.entryCurvePrice) / position.entryCurvePrice) * 100;
        }
      } catch { /* measurement only */ }
    }

    setExecuting(prev => ({ ...prev, [position.id]: true }));
    notify(`Selling ${position.symbol} (${reason})…`, "info");

    try {
      const remainingFrac = position.partialTaken
        ? Math.max(1 - (settings.partialTpFraction ?? 0.5), 0.01) : 1;
      const sim = paper ? await simulateSell({
        connection, getBondingCurveState, fetchTokenActivity, mint: position.tokenAddress,
        tokensHeld: position.tokensReceived, fraction: remainingFrac,
        solUsd: await getSolUsd().catch(() => null),
      }) : null;
      const { sig, confirmed, err, slippageUsed, attempts } = paper ? sim
        : await nativeSell(position.tokenAddress, "100%");
      if (!confirmed) {
        // Exit didn't confirm (likely slippage at the capped ladder). Count it and
        // let the monitor retry on the next poll; only mark stuck after repeated
        // failures, so one bad fill attempt doesn't strand the position.
        const c = (sellFailCountRef.current.get(position.id) || 0) + 1;
        sellFailCountRef.current.set(position.id, c);
        // Graduation is a TRANSIENT window: while a token migrates to PumpSwap, sells
        // 400/6005 for a minute or two, then recover (confirmed by manually retrying SOS
        // until it cleared). So for graduation-type failures, keep auto-retrying across
        // the migration window instead of stranding the position after 3. Other failures
        // still give up quickly.
        const gradType = /400|6005|Bad Request/i.test(String(err || "") + " " + String(attempts || ""));
        const limit = gradType ? (settings.gradSellMaxRetries ?? 20) : 3;
        const giveUp = c >= limit;
        if (!firstSellTriggerRef.current.has(position.id)) {
          firstSellTriggerRef.current.set(position.id, { at: triggerAt, curvePrice: triggerCurvePrice, feedPrice: triggerPrice });
        }
        logMilestone(position.tokenAddress, position.symbol, "sell_failed", {
          sell_fail_count: c, sell_fail_reason: String(err || "unconfirmed").slice(0, 120),
          sell_fail_attempts: String(attempts || "").slice(0, 200), trade_mode: tradeMode,
        });
        // A landed-but-failed sell still paid fees (live only). Fire-and-forget.
        if (sig && !paper) {
          getTxSolDelta(connection, sig, effPublicKey).then(d => {
            if (d != null && d < 0) {
              const prev = sellFailFeeRef.current.get(position.id) || 0;
              sellFailFeeRef.current.set(position.id, prev + (-d));
              logMilestone(position.tokenAddress, position.symbol, "sell_fail_fee", {
                sell_fail_fee_sol: +(prev + (-d)).toFixed(6), sell_fail_sig: sig });
            }
          }).catch(() => {});
        }
        console.warn(`[sell] ${position.symbol} FAILED (${c}/${limit}${gradType ? " grad" : ""}) — attempts: ${attempts || err}`);
        notify(`Sell attempt ${c} failed for ${position.symbol}: ${err || "unconfirmed"}`
          + (giveUp ? " — marked stuck" : gradType ? " — migrating, retrying" : " — retrying"), "warn");
        if (giveUp) {
          setPositions(prev => prev.map(p => p.id === position.id
            ? { ...p, stuck: true, stuckReason: String(err || "sell not confirmed").slice(0, 140) } : p));
        }
        setExecuting(prev => ({ ...prev, [position.id]: false }));
        sellFiringRef.current.delete(position.id);
        return;
      }
      // True SOL received from the confirmed tx (fixes the phantom -100% from racing snapshots)
      const solDelta    = paper ? sim.solReceived : await getTxSolDelta(connection, sig, effPublicKey);
      const finalProceeds = (solDelta != null && solDelta > 0) ? solDelta
        : Math.max((position.currentPrice / (position.entryPrice || position.currentPrice)) * position.solSpent, 0);
      // total proceeds include any earlier partial take-profit
      const solReceived = finalProceeds + (position.partialProceeds || 0);

      // Reclaim the rent locked in the now-empty token account (~0.00204 SOL, ~87% of the
      // per-trade fee). Deliberately fire-and-forget AFTER the sell has settled: it must
      // never delay or endanger the trade itself, and it self-skips if not empty.
      if (paper) {
        // paper: the rent deposit charged at buy would come back here; record it the
        // same way live does (separate column, not folded into pnlPct)
        logMilestone(position.tokenAddress, position.symbol, "rent_reclaimed", {
          rent_reclaimed_sol: PAPER_CFG.rentSol, rent_reclaim_estimated: 1 });
      } else if (settings.reclaimAccountRent ?? true) {
        setTimeout(() => {
          closeTokenAccount({ connection, pubkey: effPublicKey,
            mint: position.tokenAddress, signTransaction: effSignTransaction })
            .then(async s => {
              if (!s) return;
              // Record what came back. pnlPct books the ~0.00204 SOL rent deposit as a
              // cost at buy time (it is in sol_spent) but the refund lands in a separate
              // tx after the sell, so pnlPct understates every trade by ~2 points at a
              // 0.1 SOL stake. Kept separate rather than folded into pnlPct so the
              // historical series stays comparable; analysis adds it back.
              let refund = null;
              try { refund = await getTxSolDelta(connection, s, effPublicKey); } catch {}
              const v = (refund != null && refund > 0) ? refund : 0.00203928;
              logMilestone(position.tokenAddress, position.symbol, "rent_reclaimed", {
                rent_reclaimed_sol: +v.toFixed(6), rent_reclaim_estimated: refund > 0 ? 0 : 1 });
              console.warn(`[rent] reclaimed ${v.toFixed(5)} SOL from ${position.symbol}`);
            })
            .catch(() => {});
        }, 5000);
      }

      // ── EXIT-COST MEASUREMENT ────────────────────────────────────────────
      // What the trigger PROMISED vs what actually settled. Expected proceeds are derived
      // from the trigger price relative to entry, so this needs no USD conversion and
      // captures the whole gap: curve slippage on the way out, fees, and price decay
      // between the trigger firing and the transaction landing.
      const exitLatencyMs = Date.now() - triggerAt;
      let exitSlipPct = null, expectedProceeds = null;
      if (triggerPrice && position.entryPrice > 0 && position.solSpent > 0) {
        // fraction of the position still held at exit (a partial TP already sold some)
        const remaining = position.partialTaken
          ? Math.max(1 - (settings.partialTpFraction ?? 0.5), 0.01) : 1;
        expectedProceeds = position.solSpent * remaining * (triggerPrice / position.entryPrice);
        if (expectedProceeds > 0) {
          exitSlipPct = ((finalProceeds - expectedProceeds) / expectedProceeds) * 100;
          console.warn(`[exitcost] ${position.symbol} ${reason} — trigger implied `
            + `${expectedProceeds.toFixed(5)} SOL, got ${finalProceeds.toFixed(5)} `
            + `(${exitSlipPct >= 0 ? "+" : ""}${exitSlipPct.toFixed(1)}%) `
            + `after ${(exitLatencyMs / 1000).toFixed(1)}s`);
        }
      }

      const pnlSol = solReceived - position.solSpent;
      const pnlPct = position.solSpent > 0 ? (pnlSol / position.solSpent) * 100 : 0;
      const sign   = pnlSol >= 0 ? "+" : "";

      const closed = {
        ...position,
        status:     "closed",
        exitReason: reason,
        exitPrice:  position.currentPrice,
        exitTx:     sig,
        closedAt:   Date.now(),
        solReceived,
        pnlSol:     parseFloat(pnlSol.toFixed(6)),
        pnlPct:     parseFloat(pnlPct.toFixed(2)),
      };

      positionAddrsRef.current.delete(position.tokenAddress);
      const sellFailsBeforeFill = sellFailCountRef.current.get(position.id) || 0;
      sellFailCountRef.current.delete(position.id);  // success — reset fail counter
      setPositions(prev => prev.filter(p => p.id !== position.id));
      setHistory(prev => [closed, ...prev].slice(0, 100));
      // Free-carry measurability: extend passive tracking to 24h for tokens we took
      // profit on. Only these can carry a zero-cost residual, so this is exactly the
      // subset the ladder test needs — without extending the whole ready set.
      // Now a standalone, persisted tracker priced from the TP (not ready) price — see
      // freeCarry.js for why the earlier in-tracker ladder was replaced.
      if (reason === "TAKE_PROFIT") {
        getSolUsd().catch(() => null).then(solUsd => {
          try {
            startFreeCarry({ mint: position.tokenAddress, symbol: position.symbol,
              tpCurve: triggerCurvePrice, tpFeedUsd: triggerPrice, solUsd,
              tpRealSol: triggerRealSol });
          } catch {}
        });
      }
      releaseToken(position.tokenAddress);
      logMilestone(position.tokenAddress, position.symbol, "sold", {
        exitPrice: position.currentPrice, price: position.currentPrice,
        pnlPct: parseFloat(pnlPct.toFixed(2)),
        peakPnlPct: position.peakPnlPct ?? null, exitReason: reason,
        partialTaken: !!position.partialTaken,
        trade_mode: tradeMode,
        sim_exit_venue: sim?.sim_venue ?? "",
        exit_price_source: settings.exitPriceSource ?? "feed",
        // failed-sell delay cost: first failed trigger → eventual fill
        ...(() => {
          const f = firstSellTriggerRef.current.get(position.id);
          if (!f) return { sell_fail_count: 0 };
          firstSellTriggerRef.current.delete(position.id);
          return {
            sell_fail_count: sellFailsBeforeFill,
            sell_fail_fee_sol: sellFailFeeRef.current.get(position.id) ?? "",
            sell_delay_ms: Date.now() - f.at,
            sell_first_trigger_curve: f.curvePrice ?? "",
            sell_delay_cost_pct: (f.curvePrice > 0 && triggerCurvePrice > 0)
              ? +(((triggerCurvePrice - f.curvePrice) / f.curvePrice) * 100).toFixed(2) : "",
          };
        })(),
        partialPct: position.partialPct ?? "",
        partialProceeds: position.partialProceeds ? parseFloat(position.partialProceeds.toFixed(6)) : "",
        partialEstimated: !!position.partialEstimated,
        solReceived: parseFloat(solReceived.toFixed(6)),
        // exit-cost instrument
        trigger_price:    triggerPrice ?? "",
        exit_slip_pct:    exitSlipPct != null ? +exitSlipPct.toFixed(2) : "",
        exit_latency_ms:  exitLatencyMs,
        expected_proceeds: expectedProceeds != null ? +expectedProceeds.toFixed(6) : "",
        // ── CURVE-DERIVED PAPER BENCHMARK (feed-independent) ────────────────
        // curve_paper_pct is the return the SIGNAL earned, measured entry-curve to
        // exit-curve. Realised pnlPct is SOL in/out. The gap between them is the true
        // execution cost — which the decision-price benchmark could not measure.
        curve_entry_price: position.entryCurvePrice ?? "",
        curve_trigger_price: triggerCurvePrice ?? "",
        curve_paper_pct:  triggerCurvePct != null ? +triggerCurvePct.toFixed(2) : "",
        curve_peak_pct:   (() => { const v = curvePeakRef.current.get(position.id);
                                   return v == null ? "" : +v.toFixed(2); })(),
        // realised minus paper: negative = execution cost, positive = we beat the signal
        curve_exec_gap_pct: (triggerCurvePct != null && position.solSpent > 0)
          ? +(((solReceived - position.solSpent) / position.solSpent * 100) - triggerCurvePct).toFixed(2) : "",
      });

      notify(
        `${pnlSol >= 0 ? "✓" : "✗"} ${paper ? "PAPER " : ""}${position.symbol} closed (${reason}) — ${sign}${pnlPct.toFixed(1)}% / ${sign}${pnlSol.toFixed(4)} SOL`,
        pnlSol >= 0 ? "success" : "warn"
      );
      // Manual sells fire as "fill", auto-sells (TP/SL/trail/BE) fire as "exit"
      const isAutoExit = reason !== "MANUAL";
      fireNotification({
        kind: isAutoExit ? "exit" : "fill",
        title: `${pnlSol >= 0 ? "✓" : "✗"} ${position.symbol} ${reason}`,
        body:  `${sign}${pnlPct.toFixed(1)}% · ${sign}${pnlSol.toFixed(4)} SOL · ${solReceived.toFixed(4)} SOL received`,
        settings: settingsRef.current,
      });

    } catch (err) {
      const msg = err?.message || String(err);
      notify(`Sell failed: ${msg}`, "error");
      console.error("[executeSell]", err);
      // Flag the position as stuck so the RETRY / ABANDON controls appear in the UI.
      // (Previously only auto-sells set this, leaving manually-sold-then-failed
      // positions with no escape hatch.)
      setPositions(prev => prev.map(p =>
        p.id === position.id
          ? { ...p, stuck: true, stuckReason: msg.slice(0, 120) }
          : p));
      fireNotification({
        kind: "error",
        title: `✗ Sell failed: ${position.symbol}`,
        body:  msg.slice(0, 200),
        settings: settingsRef.current,
      });
    } finally {
      setExecuting(prev => ({ ...prev, [position.id]: false }));
      sellFiringRef.current.delete(position.id);
    }
  }, [effConnected, effPublicKey, effSignTransaction, connection, settings, notify]);

  // ── Partial profit-take: sell a fraction, keep the position open ───────────
  // Banks realised SOL early (latency-robust), then the remainder trails for the tail.
  const executePartialSell = useCallback(async (position, fraction, atPct) => {
    console.warn(`[partialTP] executePartialSell ENTER ${position.symbol} frac=${fraction} conn=${effConnected} pk=${!!effPublicKey} sign=${!!effSignTransaction}`);
    // Signer guard — same as executeBuy/executeSell. Without this, a dropped wallet
    // made effPublicKey null and .toBase58() threw mid-trade.
    const paper = !!position.paper;
    if (!paper && (!effConnected || !effPublicKey || !effSignTransaction)) {
      notify(`Partial TP skipped for ${position.symbol} — wallet not connected`, "warn");
      return;
    }
    if (partialFiringRef.current.has(position.id)) return;
    partialFiringRef.current.add(position.id);
    try {
      const pctStr = `${Math.round(fraction * 100)}%`;
      const psim = paper ? await simulateSell({
        connection, getBondingCurveState, fetchTokenActivity, mint: position.tokenAddress,
        tokensHeld: position.tokensReceived, fraction, solUsd: await getSolUsd().catch(() => null),
      }) : null;
      const { sig, confirmed, err, slippageUsed, attempts } = paper ? psim
        : await nativeSell(position.tokenAddress, pctStr);
      if (!confirmed) {
        console.warn(`[partialTP] ${position.symbol} SELL FAILED — attempts: ${attempts || err}`);
        notify(`Partial TP failed for ${position.symbol}: ${err || "unconfirmed"}`, "warn");
        return;
      }
      const solDelta = paper ? psim.solReceived : await getTxSolDelta(connection, sig, effPublicKey);
      let proceeds, estimated = false;
      if (solDelta != null && solDelta > 0) {
        proceeds = solDelta;
      } else {
        // The on-chain sell CONFIRMED (SOL is in the wallet), but reading the exact
        // tx balance-delta timed out. Do NOT record 0 — that silently drops the banked
        // amount from P&L (this is what made LAND +495% and chud +174% show as losses).
        // Estimate from the sold fraction at the partial price instead, and flag it.
        proceeds = fraction * (position.solSpent || 0) * (1 + (atPct / 100));
        estimated = true;
        console.warn(`[partialTP] ${position.symbol} tx-delta read failed — ESTIMATED proceeds ${proceeds.toFixed(4)} SOL (banked on-chain, exact value unread)`);
      }
      setPositions(prev => prev.map(p => p.id === position.id
        ? { ...p, partialTaken: true, partialProceeds: (p.partialProceeds || 0) + proceeds,
            partialPct: atPct, partialEstimated: estimated || p.partialEstimated }
        : p));
      logMilestone(position.tokenAddress, position.symbol, "partial_tp",
        { price: position.currentPrice, partialPct: atPct, partialProceeds: proceeds, partialEstimated: estimated });
      notify(`✓ ${position.symbol} — banked ${pctStr} at +${atPct.toFixed(0)}% (${proceeds.toFixed(4)} SOL${estimated ? " est" : ""})`, "success");
    } catch (e) {
      notify(`Partial TP error for ${position.symbol}: ${e.message || e}`, "warn");
    } finally {
      partialFiringRef.current.delete(position.id);
    }
  }, [effConnected, effPublicKey, effSignTransaction, connection, settings, notify]);

  // ── Price monitor (15s interval) ──────────────────────────────────────────
  // Uses positionsRef (not positions state) to avoid stale closures and
  // re-creating the interval on every position update.
  // autoSellFiringRef prevents duplicate auto-sells for the same position.
  useEffect(() => {
    if (priceMonitorRef.current) bgClearInterval(priceMonitorRef.current);
    priceMonitorRef.current = bgSetInterval(async () => {
      const open = positionsRef.current.filter(p => p.status === "open");
      if (!open.length) return;

      // Exit options come from settings (Stages A + B)
      const exitOpts = {
        gracePeriodMs:      (settings.graceSec ?? 60) * 1000,
        breakEvenAt:        settings.breakEvenAtPct ?? 5,
        trailingEnabled:    settings.trailingEnabled ?? true,
        trailingActivateAt: settings.trailingActivateAt ?? 18,
        trailDrawdownPct:   settings.trailDrawdownPct ?? 10,
        earlyStopPct:       settings.earlyStopPct ?? 12,
        earlyStopGraceSec:  settings.earlyStopGraceSec ?? 8,
      };

      for (const pos of open) {
        try {
          // ONE DexScreener call per position per poll: fetchTokenActivity returns both
          // the price and the 5m activity, so derive price from it instead of a second
          // fetchCurrentPrice call. This halves API load — needed at the 2s poll rate to
          // stay under DexScreener's ~300/min limit with several open positions.
          let act = null;
          try { act = await fetchTokenActivity(pos.tokenAddress); } catch { /* fall back to price */ }
          let price = act?.priceUsd || await fetchCurrentPrice(pos.tokenAddress);
          // In curve mode a missing feed price must not stall the position: the curve
          // block below supplies the price. Placeholder = entry price until it does.
          const curveExits = (settingsRef.current.exitPriceSource ?? "feed") === "curve" && pos.entryCurvePrice > 0;
          if (!price && !curveExits) continue;
          const feedMissing = !price;
          if (!price) price = pos.entryPrice;
          let pnl  = calcPnl(pos, price);

          // ── CURVE-DERIVED PAPER BENCHMARK ───────────────────────────────────
          // decision_price and trigger_price both come from the polled feed, which
          // prints spikes that never traded — so a decision-price P&L is NOT a valid
          // paper benchmark (it produced a +15.5% "favourable" exit slip against a
          // modelled 0.128% impact, ~120x in the wrong direction). Track the same
          // quantities from the bonding curve instead: exact, reserve-derived, and
          // incapable of spiking. Polled every other tick to bound RPC load.
          let curvePct = null;
          if (pos.entryCurvePrice > 0) {
            const tick = (curveTickRef.current.get(pos.id) || 0) + 1;
            curveTickRef.current.set(pos.id, tick);
            const curveMode = (settingsRef.current.exitPriceSource ?? "feed") === "curve";
            if (curveMode || tick % (settingsRef.current.curvePollEveryNTicks ?? 2) === 0) {
              try {
                const cs = await getBondingCurveState(connection, pos.tokenAddress);
                if (cs && cs.virtualTokenReserves > 0) {
                  const cp = cs.virtualSolReserves / cs.virtualTokenReserves;
                  curvePct = ((cp - pos.entryCurvePrice) / pos.entryCurvePrice) * 100;
                  curvePeakRef.current.set(pos.id,
                    Math.max(curvePeakRef.current.get(pos.id) ?? -1e9, curvePct));
                  curveLastRef.current.set(pos.id, { pct: curvePct, price: cp, at: Date.now() });
                }
              } catch { /* benchmark only — never gates a trade */ }
            }
            // ── CURVE-DRIVEN EXITS (exitPriceSource = "curve", experimental) ─────
            // Every exit rule (TP, stops, break-even, early stop) normally runs on the
            // polled DexScreener price, which prints prices that never traded: upward
            // prints fired false TPs (peak/exit-slip correlation -0.89) and downward
            // prints can fire false stops. In curve mode the monitor maps the on-chain
            // curve move onto the USD entry price, so every exit rule sees chain truth.
            // Costs one RPC read per open position per tick. Falls back to the feed
            // when the curve is unreadable or the token has graduated.
            if (curveMode && curvePct != null) {
              price = pos.entryPrice * (1 + curvePct / 100);
              pnl = calcPnl(pos, price);
            } else if (feedMissing) {
              // neither feed nor curve this tick — skip rather than act on a placeholder
              console.warn(`[monitor] ${pos.symbol}: no feed price and curve read failed — skipping tick`);
              continue;
            }
          }

          // Update peakPnlPct — used by break-even SL logic
          const newPeak = Math.max(pos.peakPnlPct || 0, pnl?.pct ?? 0);
          // Build the version of the position used for exit decisions, including fresh peak
          const posForExit = { ...pos, peakPnlPct: newPeak };
          let exit = shouldTriggerExit(posForExit, price, exitOpts);

          // ── Momentum-fade sell signal (first-minutes rollover) ─────────────
          // Uses the activity already fetched above (no second call).
          let mom = null;
          let momTrend = pos.momTrend || [];
          try {
            if (act) {
              const bp = act.trades5m > 0 ? act.buys5m / act.trades5m : 0.5;
              momTrend = [...momTrend, { ts: Date.now(), price: act.priceUsd,
                trades: act.trades5m, buys: act.buys5m, sells: act.sells5m }].slice(-20);
              const timing = computeTiming(momTrend, {
                sustainSec: settings.sustainWindowSec ?? 90,
                minSamples: settings.minMomentumSamples ?? 4,
              });
              const past = Date.now() - (pos.openedAt || Date.now()) > (settings.graceSec ?? 60) * 1000;
              mom = {
                buyPressure: bp, trades5m: act.trades5m, priceChange5m: act.priceChange5m, timing,
                signal: timing === "fading" ? "FADING" : bp >= 0.55 ? "STRONG" : "OK",
              };
              // capture the fade moment (price + time) for the held token's trajectory
              if (timing === "fading") {
                logMilestone(pos.tokenAddress, pos.symbol, "fading", { price });
              }
              // Auto-exit only on SUSTAINED fade (windowed), never a single dip.
              if (timing === "fading" && past && (settings.momentumAutoExit ?? false) && !exit) {
                exit = { reason: "MOMENTUM_FADE" };
              }
              // ── FAST MOMENTUM REVERSAL — get out AHEAD of the crater ──────────
              // The -20% price stop fills into the fall on fast collapses (RELIQUIA -79%,
              // COWE -55%). Sell-pressure flips before price fully craters, so exit when
              // sells dominate AND price has started rolling over — a leading signal, not
              // the lagging price stop. Uses its OWN short grace (not the SL grace) so it
              // can protect against a collapse in the first minute.
              const revPast = Date.now() - (pos.openedAt || Date.now()) > (settings.reversalGraceSec ?? 12) * 1000;
              if ((settings.momentumReversalExit ?? true) && revPast && !exit
                  && act.trades5m >= (settings.reversalMinTrades ?? 8)
                  && bp <= (settings.reversalBpThreshold ?? 0.30)
                  && act.priceChange5m <= (settings.reversalPcThreshold ?? -8)) {
                exit = { reason: "MOMENTUM_REVERSAL" };
              }
            }
          } catch { /* activity is best-effort */ }

          setPositions(prev => prev.map(p =>
            p.id === pos.id
              ? {
                  ...p,
                  currentPrice: price,
                  pnlPct:       pnl?.pct ?? p.pnlPct,
                  pnlSol:       pnl?.solPnl ?? p.pnlSol,
                  peakPnlPct:   Math.max(p.peakPnlPct || 0, pnl?.pct ?? 0),
                  momentum:     mom || p.momentum,
                  momTrend,
                }
              : p
          ));

          // ── Partial profit-take: bank a fraction once up partialTpPct, then trail rest ──
          const sref = settingsRef.current;
          const ptEnabled = sref.partialTpEnabled ?? true;
          const ptPct = sref.partialTpPct ?? 35;
          const curPct = pnl?.pct ?? 0;
          if (ptEnabled && curPct >= ptPct) {
            // arithmetic condition met — log WHY it does or doesn't proceed, so a
            // silent non-fire becomes visible instead of guessed at
            const freshP = positionsRef.current.find(p => p.id === pos.id);
            const block =
              (!pos.paper && !effConnected) ? "no effConnected"
              : (!pos.paper && !effPublicKey) ? "no effPublicKey"
              : partialFiringRef.current.has(pos.id) ? "already firing"
              : !freshP ? "no freshP"
              : freshP.status !== "open" ? "not open"
              : freshP.stuck ? "stuck"
              : freshP.partialTaken ? "already partialTaken"
              : null;
            if (block) {
              console.warn(`[partialTP] ${pos.symbol} at +${curPct.toFixed(0)}% NOT firing — ${block}`);
            } else {
              console.warn(`[partialTP] ${pos.symbol} FIRING at +${curPct.toFixed(0)}% (sell ${Math.round((sref.partialTpFraction ?? 0.5)*100)}%)`);
              executePartialSell({ ...freshP, currentPrice: price },
                sref.partialTpFraction ?? 0.5, curPct);
            }
          }

          // ── SPIKE-PRINT CONFIRMATION ─────────────────────────────────────────
          // Exit-cost data (09-02): TAKE_PROFIT lost a median 11.5% and up to 35.7%
          // between trigger and fill — with latency of only 1.2-1.8s and NO correlation
          // to latency. So the loss isn't speed: the 2s poll catches a momentary spike
          // print that was never tradeable, fires, and the price is gone before the tx
          // is built. Requiring the target to hold for N consecutive polls filters those
          // one-tick spikes out. Applies ONLY to profit-taking — loss cuts still fire
          // immediately, because delaying a stop is the opposite of what we want.
          // ── ON-CHAIN TAKE-PROFIT VERIFICATION ────────────────────────────────
          // Before selling on a profit target, confirm the gain exists ON CHAIN. The
          // polled feed prints spikes that never traded: TP exits filled a median -29.8%
          // below their trigger while stops filled +11.1% ABOVE theirs — only upward
          // readings are corrupted. One curve read per trigger (rare) settles it.
          if (exit && exit.reason === "TAKE_PROFIT" && (settingsRef.current.verifyTpOnChain ?? true)
              && pos.entryCurvePrice > 0) {
            try {
              const cs = await getBondingCurveState(connection, pos.tokenAddress);
              if (cs && cs.virtualTokenReserves > 0) {
                const nowCurve = cs.virtualSolReserves / cs.virtualTokenReserves;
                const chainPct = ((nowCurve - pos.entryCurvePrice) / pos.entryCurvePrice) * 100;
                const tgt = settingsRef.current.takeProfitPct ?? 15;
                const tol = settingsRef.current.tpChainTolerancePct ?? 5;
                if (chainPct < tgt - tol) {
                  console.warn(`[tpverify] ${pos.symbol} BLOCKED — feed says +${(pnl?.pct ?? 0).toFixed(0)}% `
                    + `but chain says ${chainPct >= 0 ? "+" : ""}${chainPct.toFixed(1)}%. Bad print, not selling.`);
                  exit = null;
                  tpConfirmRef.current.delete(pos.id);
                } else {
                  console.warn(`[tpverify] ${pos.symbol} OK — chain confirms ${chainPct >= 0 ? "+" : ""}${chainPct.toFixed(1)}%`);
                }
              }
            } catch { /* curve unreadable — fall through to the existing poll confirmation */ }
          }

          if (exit && exit.reason === "TAKE_PROFIT") {
            const need = settingsRef.current.tpConfirmPolls ?? 2;
            const seen = (tpConfirmRef.current.get(pos.id) || 0) + 1;
            tpConfirmRef.current.set(pos.id, seen);
            if (seen < need) {
              console.warn(`[tpconfirm] ${pos.symbol} at +${(pnl?.pct ?? 0).toFixed(0)}% `
                + `— holding for confirmation (${seen}/${need})`);
              exit = null;   // wait for the next poll to confirm it's a real level
            }
          } else if (!exit) {
            tpConfirmRef.current.delete(pos.id);   // target lost — reset the streak
          }

          if (exit && (pos.paper || (effConnected && effPublicKey))
              && !autoSellFiringRef.current.has(pos.id)
              && !partialFiringRef.current.has(pos.id)) {   // don't collide with an in-flight partial
            const freshPos = positionsRef.current.find(p => p.id === pos.id);
            if (!freshPos || freshPos.status !== "open") continue;
            // (native sells 100% of remaining holdings — no token-amount precondition)
            // Stuck position: skip auto-sell if it's failed too many times.
            // User must manually retry or abandon via the UI.
            if (freshPos.stuck) continue;
            const failCount = sellFailCountRef.current.get(pos.id) || 0;
            if (failCount >= 3) {
              // Mark as stuck — UI will show button to retry or abandon
              setPositions(prev => prev.map(p =>
                p.id === pos.id ? { ...p, stuck: true, stuckReason: "auto-sell failed 3 times" } : p
              ));
              notify(`⚠ ${freshPos.symbol} marked stuck — manual action required`, "warn");
              continue;
            }
            autoSellFiringRef.current.add(pos.id);
            executeSell({ ...freshPos, currentPrice: price, peakPnlPct: newPeak }, exit.reason)
              .then(() => {
                // Success — reset fail counter
                sellFailCountRef.current.delete(pos.id);
              })
              .catch(() => {
                // Failure — increment counter
                const c = (sellFailCountRef.current.get(pos.id) || 0) + 1;
                sellFailCountRef.current.set(pos.id, c);
              })
              .finally(() => autoSellFiringRef.current.delete(pos.id));
          }
        } catch {}
      }
    }, PRICE_POLL_MS);
    return () => bgClearInterval(priceMonitorRef.current);
    // settings is included so grace/breakEven changes apply on next tick
  }, [executeSell, executePartialSell, settings.graceSec, settings.breakEvenAtPct,
      settings.trailingEnabled, settings.trailingActivateAt, settings.trailDrawdownPct,
      settings.partialTpEnabled, settings.partialTpPct, effConnected, effPublicKey]);

  // ── Auto-queue + refresh + prune from scanner ─────────────────────────────
  // Called on every scan pass from App.jsx with the latest token list.
  // 1. New tokens meeting all criteria (including V/L ratio) → addToQueue
  // 2. Existing queue tokens seen in scan → refresh price/score/signal
  // 3. Tokens that degrade for 2+ consecutive scans → auto-remove
  // 4. Tokens that no longer meet hard criteria → auto-remove
  // 5. Tokens stale >10 min (not seen in scan) → auto-remove
  const checkAndQueue = useCallback((tokens, classifyMomentum) => {
    const openCount = positions.filter(p => p.status === "open").length;

    // Build a lookup map of this scan's tokens by pairAddress for O(1) access
    const scanMap = new Map(tokens.map(t => [t.pairAddress, t]));
    const now     = Date.now();

    // Helper to check V/L ratio quality gate
    const passesVolLiq = (token) => {
      const liq   = parseFloat(token.liquidity?.usd || 0);
      const vol24 = parseFloat(token.volume?.h24    || 0);
      if (liq <= 0) return false;
      return (vol24 / liq) >= (settings.minVolLiqRatio || 0);
    };

    setQueue(prev => {
      let updated = [...prev];
      const toRemove = new Set();

      // ── Refresh / prune existing queue items ────────────────────────────
      updated = updated.map(item => {
        // LAUNCH items come from the t=0 PumpPortal stream, not the DexScreener
        // scan, so the momentum-degradation prune must not touch them.
        if (item.signal?.type === "LAUNCH") return item;

        const fresh = scanMap.get(item.pairAddress);

        // Not seen in this scan at all
        if (!fresh) {
          if (now - (item.lastUpdated || item.queuedAt) > QUEUE_STALE_MS) {
            toRemove.add(item.id);
            notify(`${item.symbol} removed from queue (signal gone)`, "warn");
          }
          return item;
        }

        // Token is in the scan — re-evaluate everything
        const signal    = classifyMomentum(fresh);
        const score     = fresh._score || 0;
        const meetsMin  = score >= settings.minScore;
        const meetsConf = signal && signal.conf >= settings.minConfidence;
        const meetsVL   = passesVolLiq(fresh);

        // Hard fails — remove immediately (regardless of degradation count)
        if (!signal || !meetsMin || !meetsConf || !meetsVL) {
          toRemove.add(item.id);
          const reason = !meetsVL ? "low volume" :
                         !meetsMin ? "score dropped" :
                         !signal ? "signal lost" :
                         "low confidence";
          notify(`${item.symbol} removed (${reason})`, "warn");
          return item;
        }

        // Signal degradation tracking — soft removal after 2 consecutive bad scans
        const isStrongSig = ["EARLY MOMENTUM","UPTREND","LATE RECOVERY"].includes(signal.type);
        const newDegrade  = isStrongSig ? 0 : (item.degradeCount || 0) + 1;

        if (settings.requireMomentum && newDegrade >= 2) {
          toRemove.add(item.id);
          notify(`${item.symbol} removed (momentum faded — ${signal.type})`, "warn");
          return item;
        }

        // Still qualifies — refresh
        return {
          ...item,
          priceUsd:     parseFloat(fresh.priceUsd || 0),
          score,
          signal,
          lastUpdated:  now,
          degradeCount: newDegrade,
        };
      });

      if (toRemove.size > 0) {
        updated = updated.filter(item => {
          if (toRemove.has(item.id)) {
            queuedAddrsRef.current.delete(item.pairAddress);
            return false;
          }
          return true;
        });
      }

      return updated;
    });

    // ── Add new qualifying tokens (with two-scan confirmation + safety check) ─
    // The DexScreener momentum path is DEPRECATED as entry alpha: the sol-early-signal
    // research found these signals (vol/liq, buy-pressure, acceleration, price action)
    // have no leading edge — they fire on the second wave, after the move. Entries now
    // come from the t=0 launch-score stream (see addLaunchToQueue). This block only runs
    // if you explicitly set entrySource back to "momentum".
    const entrySource = settings.entrySource ?? "launch";
    if (entrySource === "momentum" && openCount < settings.maxPositions) {
      const confirmScans  = settings.confirmScans ?? 2;     // require this many sightings
      const candidateTTL  = 5 * 60 * 1000;                  // forget after 5 min of no sighting

      // First: filter through all sync gates to get candidates
      const candidates = [];
      const seenThisScan = new Set();
      for (const token of tokens) {
        if ((token._score || 0) < settings.minScore) continue;
        if (!passesVolLiq(token)) continue;
        const signal = classifyMomentum(token);
        if (!signal) continue;
        if (signal.conf < settings.minConfidence) continue;
        if (settings.requireMomentum && !["EARLY MOMENTUM","UPTREND"].includes(signal.type)) continue;
        // Dedup early — no need to safety-check tokens we won't queue
        const addr = token.baseToken?.address;
        if (queuedAddrsRef.current.has(token.pairAddress)) continue;
        if (positionAddrsRef.current.has(addr)) continue;
        const last = cooldownRef.current[addr];
        if (last && Date.now() - last < settings.cooldownMinutes * 60000) continue;

        seenThisScan.add(token.pairAddress);

        // ── Two-scan confirmation gate ──────────────────────────────────────
        // First sighting: add to candidates map, do NOT queue yet.
        // Nth sighting (N >= confirmScans): promote to safety check + queue.
        if (confirmScans > 1) {
          const existing = candidatesRef.current.get(token.pairAddress);
          if (!existing) {
            // First time we've seen this with a valid signal — start tracking
            candidatesRef.current.set(token.pairAddress, {
              firstSeen: now,
              count:     1,
              lastSig:   signal.type,
            });
            continue; // skip queue for this scan
          }
          // Already tracked — increment and check if confirmed
          existing.count += 1;
          existing.lastSig = signal.type;
          if (existing.count < confirmScans) {
            continue; // need more sightings
          }
          // Confirmed — falls through to queue, candidate record can be cleared
          candidatesRef.current.delete(token.pairAddress);
        }

        candidates.push({ token, signal });
      }

      // Garbage-collect stale candidate records (not seen this scan, older than TTL)
      for (const [pairAddr, info] of candidatesRef.current.entries()) {
        if (!seenThisScan.has(pairAddr) && now - info.firstSeen > candidateTTL) {
          candidatesRef.current.delete(pairAddr);
        }
      }

      // Then: run safety checks in parallel and queue only safe ones.
      if (settings.enableSafetyCheck === false) {
        candidates.forEach(({ token, signal }) => addToQueue(token, signal));
      } else {
        const safetyOpts = {
          maxRiskScore:       settings.maxRiskScore       ?? 60,
          allowUnprofiled:    settings.allowUnprofiled    ?? false,
          blockHardFails:     settings.blockHardFails     ?? true,
          blockHighOwnership: settings.blockHighOwnership ?? true,
        };

        candidates.forEach(async ({ token, signal }) => {
          try {
            const safety = await checkTokenSafety(token.baseToken?.address, safetyOpts);
            if (!safety.safe) {
              if (safety.severity === "hard") {
                notify(`✕ ${token.baseToken?.symbol || "?"} blocked: ${safety.reason}`, "warn");
              }
              return;
            }
            addToQueue(token, signal, safety.report);
          } catch (err) {
            console.warn("[safety] check failed:", err.message);
          }
        });
      }
    }
  }, [settings, positions, addToQueue, notify]);

  // ── Launch-score entry path (t=0 PumpPortal stream) ─────────────────────────
  // Brand-new tokens are not yet on RugCheck (they'd 404), and firing a RugCheck
  // call per auto-queued launch floods the API to 429s. So we do NOT gate launch
  // queueing on RugCheck — it can't assess a token this young. Safety is advisory
  // here; enforce it at buy time if desired. We seed an initial USD price from the
  // bonding-curve reserves so the queue shows a real price (not 0) and P&L has a basis.
  const addLaunchToQueue = useCallback(async (launch, source = "manual") => {
    logMilestone(launch.mint, launch.symbol, "queued", {
      source, score: launch.score, devSol: launch.devSol,
      price: launch.eligibility?.priceUsd,
    });
    // Queued price MUST be the LIVE price at queue time — eligibility.priceUsd is updated
    // every poll. Using launch.priceSol (frozen at first sighting) made the drag gate
    // measure run-up since the token FIRST appeared, not since we queued it, so anything
    // that had pumped got skipped as "buying a spike" (+98% false drag).
    let priceUsd = launch.eligibility?.priceUsd || 0;
    if (!priceUsd) {
      try {
        const solUsd = await getSolUsd();
        if (launch.priceSol > 0 && solUsd > 0) priceUsd = launch.priceSol * solUsd;
      } catch { /* leave 0 — display falls back gracefully */ }
    }

    const token = {
      baseToken:   { address: launch.mint, symbol: launch.symbol, name: launch.name },
      pairAddress: launch.mint,              // mint as the unique key (no DEX pair yet)
      priceUsd,
      _score:      launch.score,
      _mint:       launch.mint,
      _activity:   launch.eligibility || null,   // trades5m, priceChange5m, buys/sells, vol, liq, pairAddress
      _pairAddress: launch.eligibility?.pairAddress || null,
    };
    const signal = {
      type: "LAUNCH",
      strength: launch.score >= 70 ? "STRONG" : launch.score >= 55 ? "MODERATE" : "WEAK",
      conf: launch.score, color: "#7c5cff", icon: "✦", volatility: 0,
      detail: `t=0 score ${launch.score} · dev ${Number(launch.devSol).toFixed(2)} SOL · `
            + `creator ${launch.priorGrads}/${launch.priorCount} grads`,
    };
    addToQueue(token, signal);
  }, [addToQueue]);

  // ── Live queue activity for LAUNCH items ────────────────────────────────────
  // Keeps queued launch tokens updating with live 5m activity + a short trend, so
  // you can time the buy inside the narrow window instead of buying blind or late.
  // Computes a timing signal: hot (accelerating + buy pressure) → fading (rolling over).
  const queueRef = useRef([]);
  useEffect(() => { queueRef.current = queue; }, [queue]);

  // Free-carry residual sweep — every 30s, independent of open positions, persisted
  // across reloads. ~1 curve read per tracked residual per sweep (≈1/day enter).
  // Holder / dump watch sweep — every 5s, one batched RPC for all tracked tokens.
  const hwBusyRef = useRef(false);
  useEffect(() => {
    const iv = bgSetInterval(async () => {
      if (hwBusyRef.current) return;
      hwBusyRef.current = true;
      try { await holderSweep({ connection, logMilestone }); }
      catch (e) { console.warn("[holders] sweep failed:", e?.message); }
      finally { hwBusyRef.current = false; }
    }, 5000);
    return () => bgClearInterval(iv);
  }, [connection]);

  const fcBusyRef = useRef(false);
  useEffect(() => {
    const iv = bgSetInterval(async () => {
      if (fcBusyRef.current) return;
      fcBusyRef.current = true;
      try { await pollFreeCarry({ connection, getBondingCurveState, fetchTokenActivity, logMilestone }); }
      catch (e) { console.warn("[freecarry] sweep failed:", e?.message); }
      finally { fcBusyRef.current = false; }
    }, 30000);
    return () => bgClearInterval(iv);
  }, [connection]);
  useEffect(() => {
    const iv = bgSetInterval(async () => {
      const launchItems = queueRef.current.filter(q => q.signal?.type === "LAUNCH");
      for (const item of launchItems.slice(0, 8)) {
        const act = await fetchTokenActivity(item.tokenAddress);
        if (!act) continue;
        setQueue(prev => prev.map(q => {
          if (q.id !== item.id) return q;
          const sample = { ts: Date.now(), price: act.priceUsd, trades: act.trades5m,
                           buys: act.buys5m, sells: act.sells5m };
          const trend = [...(q.trend || []), sample].slice(-20);
          const bp = act.trades5m > 0 ? act.buys5m / act.trades5m : 0.5;
          const timing = computeTiming(trend, {
            sustainSec: settingsRef.current.sustainWindowSec ?? 90,
            minSamples: settingsRef.current.minMomentumSamples ?? 4,
          });
          return { ...q, activity: act, trend, buyPressure: bp, timing,
                   priceUsd: act.priceUsd || q.priceUsd, lastUpdated: Date.now(),
                   pairAddressReal: act.pairAddress || q.pairAddressReal };
        }));
      }
    }, 6000);
    return () => bgClearInterval(iv);
  }, []);
  // Stats are per trade mode: paper and live results are never pooled.
  const isPaperMode = (settings.tradeMode ?? "paper") === "paper";
  const modeHistory = history.filter(p => !!p.paper === isPaperMode);
  const stats = {
    openCount:   positions.filter(p => p.status === "open").length,
    queueCount:  queue.length,
    totalPnlSol: modeHistory.reduce((s, p) => s + (p.pnlSol || 0), 0),
    totalPnlPct: modeHistory.length
      ? modeHistory.reduce((s, p) => s + (p.pnlPct || 0), 0) / modeHistory.length
      : 0,
    winRate:     modeHistory.length
      ? (modeHistory.filter(p => p.pnlSol > 0).length / modeHistory.length) * 100
      : 0,
    tradeCount: modeHistory.length,
    mode: isPaperMode ? "paper" : "live",
  };

  return {
    settings, updateSettings,
    queue: sortQueue(queue, queueSort),
    queueSort, setQueueSort,
    addToQueue, removeFromQueue, updateQueueItem, clearQueue,
    addLaunchToQueue,
    burner,
    retryPosition, abandonPosition,
    positions, history,
    executing,
    notifications, dismissNotif,
    executeBuy, executeSell,
    checkAndQueue,
    stats,
    connected,
    canTrade: effConnected || isPaperMode,
    paperMode: isPaperMode,
    tradingAddress: effPublicKey?.toString?.() || null,
    walletAddress: publicKey?.toString(),
  };
}
