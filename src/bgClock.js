// ── Background-proof timers ──────────────────────────────────────────────────────
// 2026-12-03. Chrome throttles timers in a hidden or minimised tab to about once per
// MINUTE ("intensive wake-up throttling", after ~5 min hidden). The 11-20 → 12-03
// export shows it: the holder watch, set to sample every 5s, had a 60s gap on 90% of
// tokens (median 15 samples instead of ~180), and early stops on positions held
// through a throttled stretch filled ~4 points worse. The exit monitor (2s), the launch
// poller (6s) and every sweep run on the same kind of timer.
//
// Timers inside a dedicated Web Worker are not subject to that throttling. One shared
// worker keeps the clock; the page runs each callback when the worker's tick message
// arrives. Same signature as setInterval / clearInterval. Falls back to the normal
// timers if workers are unavailable.
//
// This does not stop the browser from FREEZING or discarding a background tab (Memory
// Saver / Energy Saver). Exclude the app's site from Memory Saver in Chrome settings.

let worker = null;
let nextId = 1;
const handlers = new Map();
let fallback = false;

function ensureWorker() {
  if (worker || fallback) return;
  try {
    const src = `
      const timers = new Map();
      onmessage = (e) => {
        const { op, id, ms } = e.data;
        if (op === "start") timers.set(id, setInterval(() => postMessage(id), ms));
        else if (op === "stop") { clearInterval(timers.get(id)); timers.delete(id); }
      };`;
    worker = new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
    worker.onmessage = (e) => { const fn = handlers.get(e.data); if (fn) { try { fn(); } catch (err) { console.error(err); } } };
  } catch (e) {
    fallback = true;
    console.warn("[bgClock] Web Worker unavailable — timers will be throttled in background tabs:", e?.message);
  }
}

export function bgSetInterval(fn, ms) {
  ensureWorker();
  if (fallback) return { native: setInterval(fn, ms) };
  const id = nextId++;
  handlers.set(id, fn);
  worker.postMessage({ op: "start", id, ms });
  return id;
}

export function bgClearInterval(id) {
  if (id == null) return;
  if (typeof id === "object" && id.native != null) { clearInterval(id.native); return; }
  handlers.delete(id);
  worker?.postMessage({ op: "stop", id });
}
