// LaunchFeed.jsx — live t=0 launch-score feed (the new entry brain).
// Streams pump.fun creations via PumpPortal, scores each at second zero, ranks them,
// and lets you queue high-score launches (which then run through the existing safety,
// execution, and trailing-exit plumbing). Paper-first: queueing is manual unless you
// turn on auto-queue, and buys are manual unless autoExecute is on.

import { useEffect, useRef, useState, useMemo } from "react";
import { useLaunchStream, getStreamDiag } from "./pumpStream.js";
import { storageReport } from "./storageGuard.js";
import { kvBackend } from "./kvStore.js";
import { MODEL_INFO } from "./launchScore.js";
import { BurnerWallet } from "./BurnerWallet.jsx";
import { PumpPortalProbe } from "./PumpPortalProbe.jsx";

const scoreColor = (s) =>
  s >= 70 ? "#00e5c3" : s >= 55 ? "#b8f542" : s >= 40 ? "#f0a500" : "#64748b";

// eligibility state -> { label, color, canQueue }
const ELIG = {
  pending:   { label: "…WAITING",   color: "#64748b", canQueue: false },
  checking:  { label: "…CHECKING",  color: "#f0a500", canQueue: false },
  eligible:  { label: "✓ ELIGIBLE", color: "#00e5c3", canQueue: true  },
  stagnant:  { label: "◷ STAGNANT", color: "#f0a500", canQueue: false },
  collapsed: { label: "✗ COLLAPSED", color: "#ff3860", canQueue: false },
  no_exit:   { label: "✗ NO EXIT",  color: "#ff3860", canQueue: false },
  no_route:  { label: "…UNLISTED", color: "#64748b", canQueue: false },
};
const eligOf = (l) => ELIG[l.eligibility?.state || "pending"] || ELIG.pending;
const fmtPct = (v) => (v > 0 ? "+" : "") + (v ?? 0).toFixed(0) + "%";

function StatusPill({ status }) {
  const map = {
    live: ["#00e5c3", "LIVE"], connecting: ["#f0a500", "CONNECTING"],
    reconnecting: ["#f0a500", "RECONNECTING"], off: ["#64748b", "OFF"], idle: ["#64748b", "IDLE"],
    blocked: ["#ff3860", "PUMPPORTAL UNREACHABLE — BACKING OFF"],
    other_tab: ["#64748b", "WAITING — APP OPEN IN ANOTHER TAB"],
  };
  const [c, label] = map[status] || map.idle;
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: "0.6rem",
      fontFamily: "var(--font-mono)", color: c, letterSpacing: "0.1em" }}>
      <span style={{ width: 7, height: 7, borderRadius: "50%", background: c,
        boxShadow: status === "live" ? `0 0 6px ${c}` : "none" }} />{label}
    </span>
  );
}

export function LaunchFeed({ trading }) {
  const s = trading.settings;
  const minScore = s.minLaunchScore ?? 55;
  const { launches, status, stats, migrations } = useLaunchStream({
    enabled: (s.entrySource ?? "launch") !== "off",
    keep: 80,
    confirmWindowSec: s.confirmWindowSec ?? 90,
    probeSol: s.probeSol ?? 0.05,
    minRecovery: s.minRoundTripRecovery ?? 0.7,
    minTrades5m: s.minTrades5m ?? 4,
    minLiqUsd: s.minLiqUsd ?? 400,
    collapseDropPct: s.collapseDropPct ?? 40,
    sustainSec: s.sustainWindowSec ?? 90,
    minSamples: s.minMomentumSamples ?? 4,
    minSustainScore: s.minSustainScore ?? 60,
    minSustainedAgeSec: s.minSustainedAgeSec ?? 75,
    minSustainPcH1: s.minSustainPcH1 ?? 40,
    maxSustainPcH1: s.maxSustainPcH1 ?? 120,
    minSustainVolH1: s.minSustainVolH1 ?? 1500,
    validateMinScore: Math.min(minScore, s.minExecScore ?? 68),
    queueMinScore: s.minExecScore ?? 68,
  });

  const ranked = useMemo(
    () => [...launches].sort((a, b) => b.score - a.score), [launches]);
  const isPlaceholder = !!MODEL_INFO._note;
  const [expanded, setExpanded] = useState(null);   // mint whose inline chart is open
  const [onlyActionable, setOnlyActionable] = useState(false);
  const actionableCount = launches.filter(l =>
    l.eligibility?.timing === "sustained" && l.eligibility?.passedFilter === 1
    && l.eligibility?.sustainedSince
    && Date.now() - l.eligibility.sustainedSince >= (s.minSustainedAgeSec ?? 75) * 1000).length;

  // Auto-queue newly-eligible launches that clear the QUALITY gates (deduped) when enabled.
  // Only ELIGIBLE launches (survived the confirmation window, still sellable) are queued —
  // this is what stops unvalidated/collapsed tokens from ever being auto-bought.
  const seen = useRef(new Set());
  const funnelRef = useRef(0);   // throttles the funnel log to once a minute
  useEffect(() => {
    if (!s.launchAutoQueue) {
      // Loud, not silent: a master switch that is off should never look like "no candidates".
      console.warn("[autoqueue] DISABLED — launchAutoQueue is off, nothing will queue.");
      return;
    }
    const minExec = s.minExecScore ?? 68;
    const minDev  = s.minDevSol ?? 1.0;
    const millN   = s.millMinLaunches ?? 5;
    const minAgeMs = (s.minSustainedAgeSec ?? 75) * 1000;
    const now = Date.now();
    // Funnel counters — so "nothing queued" can be diagnosed as quiet-vs-blocked at a glance.
    const cut = { seen:0, notEligible:0, notSustained:0, tooYoung:0, filter:0, score:0, dev:0, serial:0, mill:0, queued:0 };
    for (const l of launches) {
      if (seen.current.has(l.mint)) { cut.seen++; continue; }
      if (l.eligibility?.state !== "eligible") { cut.notEligible++; continue; }   // survival gate
      if (l.eligibility?.timing !== "sustained") { cut.notSustained++; continue; } // sustained-momentum gate
      // persistence gate — must have held sustained continuously for minSustainedAgeSec.
      // Data: tokens fading inside 90s hit +20% only 17-30%; those holding 90-300s hit 60%.
      const since = l.eligibility?.sustainedSince;
      if (!since || now - since < minAgeMs) { cut.tooYoung++; continue; }
      // launch-age cap: sustained must have started within maxSustainStartSec of launch
      const maxStart = (s.maxSustainStartSec ?? 300) * 1000;
      if (maxStart > 0 && l.ts && since - l.ts > maxStart) { cut.tooOld = (cut.tooOld||0)+1; continue; }
      if (l.eligibility?.passedFilter !== 1) { cut.filter++; continue; }           // non-mayhem + pcH1 + volH1
      if (l.score < minExec) { cut.score++; continue; }
      if ((l.devSol ?? 0) < minDev) { cut.dev++; continue; }
      // Serial-launcher gate. Own captures (n=1,266): f_priorCount rho -0.206 —
      // creators with more prior launches do WORSE. Off by default (0) so it can be
      // enabled as a single clean variable rather than alongside the devSol change.
      const maxPrior = s.maxPriorCount ?? 0;
      if (maxPrior > 0 && (l.priorCount ?? 0) > maxPrior) { cut.serial = (cut.serial||0)+1; continue; }
      if (s.blockTokenMills && l.priorCount >= millN && (l.priorGrads ?? 0) === 0) { cut.mill++; continue; }
      seen.current.add(l.mint);
      cut.queued++;
      trading.addLaunchToQueue(l, "auto");
    }
    // Report the funnel once a minute rather than every pass (which would spam).
    if (!funnelRef.current || now - funnelRef.current > 60000) {
      funnelRef.current = now;
      console.warn(`[funnel] tracking ${launches.length} | already-seen ${cut.seen} | `
        + `not-eligible ${cut.notEligible} | not-sustained ${cut.notSustained} | `
        + `held<${(minAgeMs/1000)}s ${cut.tooYoung} | too-old ${cut.tooOld||0} | failed-filter(vol/pcH1) ${cut.filter} | `
        + `score<${minExec} ${cut.score} | dev<${minDev} ${cut.dev} | serial ${cut.serial||0} | mill ${cut.mill} `
        + `>>> QUEUED ${cut.queued}`);
      // Throughput line: if sampleEvery climbs past ~25s or the oldest launch is under
      // ~5 min, tokens cannot complete confirm → sustained → hold and nothing queues.
      const d = getStreamDiag();
      const oldest = launches.length ? Math.round((now - Math.min(...launches.map(l => l.ts || now))) / 1000) : 0;
      console.warn(`[pipeline] ${d.perMin} launches/min | polled pool ${d.pool} (queue-eligible ${d.qPool ?? 0}) | `
        + `batch ${d.batch}/6s | each sampled every ~${d.sampleEveryS ?? "-"}s | `
        + `oldest in list ${oldest}s${d.evictedInProgress ? ` | CAP HIT ${d.evictedInProgress}x` : ""}`);
      const st = storageReport();
      (st.pctOf5MB >= 85 ? console.error : console.warn)(`[storage] research → ${kvBackend()} | localStorage ${st.totalKB} KB (~${st.pctOf5MB}% of 5 MB) | ${st.top.join(" | ")}`);
    }
  }, [launches, s.launchAutoQueue, s.minExecScore, s.minDevSol, s.blockTokenMills, s.millMinLaunches, trading]);

  const set = (patch) => trading.updateSettings(patch);

  return (
    <div style={{ paddingTop: 16, animation: "fadeIn 0.2s ease" }}>
      {isPlaceholder && (
        <div style={{ background: "#f0a50012", border: "1px solid #f0a50040", borderRadius: 8,
          padding: "10px 12px", marginBottom: 14, fontSize: "0.66rem", color: "#f0a500", lineHeight: 1.6 }}>
          ⚠ Using PLACEHOLDER model coefficients. Run <code>launch_score.py</code> on your real
          creator_dataset.csv and replace <code>src/launchModel.json</code> with the export to
          calibrate scores to your data.
        </div>
      )}

      <div style={{ display: "flex", alignItems: "center", gap: 16, marginBottom: 14, flexWrap: "wrap" }}>
        <StatusPill status={status} />
        <span style={{ fontSize: "0.62rem", color: "var(--muted)", fontFamily: "var(--font-mono)" }}>
          creators tracked {stats.creators.toLocaleString()} · graduations seen {stats.grads.toLocaleString()}
          {migrations > 0 ? ` · +${migrations} this session` : ""}
        </span>
      </div>

      <p style={{ fontSize: "0.68rem", color: "var(--muted2)", marginBottom: 14, lineHeight: 1.6 }}>
        Scored at the moment of creation from the dev's initial buy and the creator's track record —
        the leading signal validated in research. The creator history builds as the stream runs
        (graduations feed back in), so scores sharpen over time. Queueing is manual unless you enable
        auto-queue; buys stay manual unless <code>autoExecute</code> is on.
      </p>

      {/* controls */}
      <div style={{ display: "flex", alignItems: "center", gap: 18, marginBottom: 16, flexWrap: "wrap" }}>
        <label style={{ fontSize: "0.64rem", color: "var(--muted)", fontFamily: "var(--font-mono)" }}>
          MIN SCORE {minScore}
          <input type="range" min={0} max={90} value={minScore}
            onChange={(e) => set({ minLaunchScore: Number(e.target.value) })}
            style={{ verticalAlign: "middle", marginLeft: 8, width: 120 }} />
        </label>
        <label style={{ fontSize: "0.64rem", color: "var(--muted)", fontFamily: "var(--font-mono)",
          display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
          <input type="checkbox" checked={!!s.launchAutoQueue}
            onChange={(e) => set({ launchAutoQueue: e.target.checked })} />
          AUTO-QUEUE ≥ MIN
        </label>
        <span style={{ fontSize: "0.6rem", color: s.autoExecute ? "#ff3860" : "var(--muted)",
          fontFamily: "var(--font-mono)" }}>
          {s.autoExecute ? "● AUTO-EXECUTE ON (real buys)" : "○ manual buy (paper-safe)"}
        </span>
        <BurnerWallet trading={trading} />
        <PumpPortalProbe trading={trading} />
        <button onClick={() => setOnlyActionable(v => !v)} style={{
          background: onlyActionable ? "#00e5c322" : "transparent",
          border: `1px solid ${onlyActionable ? "#00e5c3" : "var(--border)"}`,
          color: onlyActionable ? "#00e5c3" : "var(--muted)", borderRadius: 6,
          padding: "5px 10px", fontSize: "0.6rem", fontFamily: "var(--font-mono)",
          cursor: "pointer", letterSpacing: "0.04em" }}>
          ★ ACTIONABLE ONLY {actionableCount > 0 && `(${actionableCount})`}
        </button>
      </div>

      {/* Pipeline diagnostic — shows WHERE tokens are stalling, so a stuck stage is
          visible immediately instead of appearing as a silently empty feed. */}
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", margin: "0 0 10px",
        fontSize: "0.56rem", fontFamily: "var(--font-mono)", color: "var(--muted)" }}>
        {(() => {
          const c = {};
          for (const l of launches) {
            const st = l.eligibility?.state || "pending";
            c[st] = (c[st] || 0) + 1;
          }
          const sust = launches.filter(l => l.eligibility?.timing === "sustained").length;
          const order = ["pending", "checking", "no_route", "stagnant", "eligible", "collapsed"];
          return (
            <>
              <span style={{ color: "var(--muted2)" }}>PIPELINE:</span>
              {order.filter(k => c[k]).map(k => (
                <span key={k} style={{ color: k === "eligible" ? "#00e5c3" : "var(--muted)" }}>
                  {k} {c[k]}
                </span>
              ))}
              <span style={{ color: sust ? "#00e5c3" : "var(--muted)" }}>sustained {sust}</span>
              <span style={{ color: actionableCount ? "#00e5c3" : "var(--muted)" }}>★ {actionableCount}</span>
            </>
          );
        })()}
      </div>

      {/* feed */}
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {ranked.filter(l => l.score >= minScore).length === 0 && (
          <p style={{ textAlign: "center", padding: 40, color: "var(--muted)", fontSize: "0.75rem" }}>
            {status === "live" ? "Waiting for launches above the score threshold…"
              : "Stream not connected."}
          </p>
        )}
        {ranked.filter(l => l.score >= minScore &&
          (!onlyActionable || (l.eligibility?.timing === "sustained" && l.eligibility?.passedFilter === 1)))
          .map((l) => {
          const e = eligOf(l);
          const canQueue = l.graduated || e.canQueue;   // graduated = definitively alive
          const el = l.eligibility || {};
          const isActionable = el.timing === "sustained" && el.passedFilter === 1;
          const hasAct = el.trades5m != null;
          const pc = el.priceChange5m ?? 0;
          const pcColor = pc > 0 ? "#00e5c3" : pc < 0 ? "#ff3860" : "var(--muted)";
          const isOpen = expanded === l.mint;
          return (
          <div key={l.mint}>
          <div style={{ display: "grid",
            gridTemplateColumns: "40px 1fr auto auto auto 26px auto", alignItems: "center", gap: 10,
            padding: "9px 12px",
            background: isActionable ? "#00e5c30f" : "var(--panel, #13171f)",
            border: `1px solid ${isActionable ? "#00e5c3" : "var(--border)"}`, borderRadius: 8,
            borderBottomLeftRadius: isOpen ? 0 : 8, borderBottomRightRadius: isOpen ? 0 : 8 }}>
            <div style={{ fontFamily: "var(--font-mono)", fontWeight: 700, fontSize: "0.9rem",
              color: scoreColor(l.score), textAlign: "center" }}>{l.score}</div>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: "0.74rem", color: "var(--text, #e2e8f0)", fontWeight: 600,
                whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {l.symbol} {l.isMayhem && <span style={{ color: "#ff3860", fontSize: "0.58rem" }}>⚡</span>}
              </div>
              <div style={{ fontSize: "0.58rem", fontFamily: "var(--font-mono)" }}>
                {hasAct
                  ? <><span style={{ color: pcColor }}>{fmtPct(pc)} 5m</span>
                      <span style={{ color: "var(--muted)" }}> · {el.trades5m}tx</span>
                      {el.buyPressure != null && <span style={{
                        color: el.buyPressure >= 0.55 ? "#00e5c3" : el.buyPressure < 0.45 ? "#ff3860" : "var(--muted)" }}>
                        {" · "}{Math.round(el.buyPressure*100)}%buys</span>}
                      {el.state === "eligible" && el.timing && el.timing !== "building" && (() => {
                        const map = {
                          sustained: ["#00e5c3", "▲SUSTAINED"], steady: ["#b8f542", "•STEADY"],
                          cooling: ["#f0a500", "•COOLING"], fading: ["#ff3860", "▼FADING"],
                        };
                        const [c2, lbl] = map[el.timing] || ["var(--muted)", ""];
                        const star = el.timing === "sustained" && el.passedFilter === 1;
                        // maturity countdown — shows the persistence gate filling
                        let mat = null;
                        if (el.timing === "sustained" && el.sustainedSince) {
                          const need = s.minSustainedAgeSec ?? 75;
                          const age = Math.floor((Date.now() - el.sustainedSince) / 1000);
                          mat = age >= need ? " READY" : ` ${age}/${need}s`;
                        }
                        return lbl ? <span style={{ color: c2, fontWeight: 700 }}>
                          {" · "}{star ? "★" : ""}{lbl}{mat && <span style={{
                            color: mat === " READY" ? "#00e5c3" : "var(--muted)" }}>{mat}</span>}</span> : null;
                      })()}
                    </>
                  : <span style={{ color: "var(--muted)" }}>{new Date(l.ts).toLocaleTimeString()}</span>}
              </div>
            </div>
            <div style={{ fontSize: "0.62rem", color: "var(--muted2)", fontFamily: "var(--font-mono)", textAlign: "right" }}>
              dev {l.devSol.toFixed(2)}
            </div>
            <div style={{ fontSize: "0.62rem", color: l.priorGrads > 0 ? "#b8f542" : "var(--muted)",
              fontFamily: "var(--font-mono)", textAlign: "right" }}>
              {l.priorGrads}/{l.priorCount}
            </div>
            <div style={{ fontSize: "0.56rem", fontFamily: "var(--font-mono)", textAlign: "right",
              color: l.graduated ? "#00e5c3" : e.color, minWidth: 74 }}>
              {l.graduated ? "◆ GRAD" : e.label}
              {el.state === "collapsed" && el.recovered != null &&
                <span style={{ color: "var(--muted)" }}> {Math.round(el.recovered*100)}%</span>}
            </div>
            <button onClick={() => setExpanded(isOpen ? null : l.mint)}
              title={el.pairAddress ? "Toggle chart" : "Chart available once listed"}
              disabled={!el.pairAddress}
              style={{ background: "transparent", border: "none",
                color: el.pairAddress ? "var(--muted2)" : "var(--border)",
                cursor: el.pairAddress ? "pointer" : "default", fontSize: "0.7rem", padding: 2 }}>
              {isOpen ? "▲" : "▼"}
            </button>
            <button onClick={() => canQueue && trading.addLaunchToQueue(l)}
              disabled={!canQueue}
              title={canQueue ? "Queue for buy" : `Not queueable (${e.label.trim()})`}
              style={{
              background: canQueue ? "var(--accent, #00e5c3)" : "var(--border)",
              color: canQueue ? "#06121a" : "var(--muted)", border: "none", borderRadius: 6,
              padding: "5px 11px", fontSize: "0.62rem", fontWeight: 700, fontFamily: "var(--font-mono)",
              cursor: canQueue ? "pointer" : "not-allowed", letterSpacing: "0.05em",
              opacity: canQueue ? 1 : 0.5 }}>QUEUE</button>
          </div>
          {isOpen && el.pairAddress && (
            <iframe title={`chart-${l.mint}`} loading="lazy"
              src={`https://dexscreener.com/solana/${el.pairAddress}?embed=1&theme=dark&info=0&trades=0`}
              style={{ width: "100%", height: 320, border: "1px solid var(--border)",
                borderTop: "none", borderBottomLeftRadius: 8, borderBottomRightRadius: 8,
                background: "#0a0e14" }} />
          )}
          </div>
          );
        })}
      </div>
    </div>
  );
}
