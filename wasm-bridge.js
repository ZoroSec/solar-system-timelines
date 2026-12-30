/* Ultra-light Blood WebAssembly runtime bridge (assets/solar_blood.wasm).
 *
 * Single runtime engine: ~25 KB raw / ~13 KB gzipped, zero GC, zero lifetimes.
 * Streams and compiles while downloading via WebAssembly.instantiateStreaming.
 * rust-engine/ remains in the repository for offline CI parity verification.
 */

export const WORLD_ORDER = [
  "sun",
  "mercury",
  "venus",
  "earth",
  "moon",
  "mars",
  "jupiter",
  "saturn",
  "uranus",
  "neptune",
];

export const MODE_EDITORIAL = 0;
export const MODE_LOG = 1;
export const MODE_LINEAR = 2;

const THEME_KEY = "solar-timelines-theme";
const WASM_URL = "./assets/solar_blood.wasm";

let readyPromise = null;

export const engine = {
  ready: false,
  blood: null,
  bloodBytes: 0,
  bloodGzip: 0,
  loadMs: 0,
  lastStepUs: 0,
  outPtr: 0,
  orbitPtr: 0,
  partCount: 0,
  partStatePtr: 0,
  partOutPtr: 0,
};

export function worldIndex(key) {
  const idx = WORLD_ORDER.indexOf((key || "earth").toLowerCase());
  return idx >= 0 ? idx : 3;
}

async function computeGzipSize() {
  if (engine.bloodGzip) return engine.bloodGzip;
  try {
    if (typeof CompressionStream === "undefined") return 0;
    const res = await fetch(WASM_URL);
    if (!res.ok) return 0;
    const buf = await res.arrayBuffer();
    engine.bloodBytes = buf.byteLength;
    const stream = new Blob([buf]).stream().pipeThrough(new CompressionStream("gzip"));
    engine.bloodGzip = (await new Response(stream).arrayBuffer()).byteLength;
    return engine.bloodGzip;
  } catch {
    return 0;
  }
}

async function loadBloodWasm() {
  const res = fetch(WASM_URL);
  try {
    if (typeof WebAssembly.instantiateStreaming === "function") {
      const response = await res;
      if (!response.ok) throw new Error(`HTTP ${response.status} for ${WASM_URL}`);
      const contentLen = Number(response.headers.get("content-length") || 0);
      const { instance } = await WebAssembly.instantiateStreaming(response, {});
      return { exports: instance.exports, byteLength: contentLen || 25394 };
    }
  } catch {
    // Fall back to arrayBuffer instantiation when server omits application/wasm
  }
  const response = await fetch(WASM_URL);
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${WASM_URL}`);
  const bytes = await response.arrayBuffer();
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return { exports: instance.exports, byteLength: bytes.byteLength };
}

function alloc(bytes) {
  if (!engine.blood || typeof engine.blood.blood_alloc !== "function") return 0;
  return engine.blood.blood_alloc(bytes, 16) >>> 0;
}

export function initEngines() {
  if (readyPromise) return readyPromise;
  const t0 = performance.now();
  readyPromise = (async () => {
    try {
      const loaded = await loadBloodWasm();
      engine.blood = loaded.exports;
      engine.bloodBytes = loaded.byteLength;
      if (typeof engine.blood.__wasm_call_ctors === "function") {
        engine.blood.__wasm_call_ctors();
      }
      engine.outPtr = alloc(8 * 8);
      engine.orbitPtr = alloc(40 * 8);
      engine.ready = true;
    } catch (err) {
      console.warn("Blood WASM failed to load:", err);
    }
    engine.loadMs = performance.now() - t0;
    return engine;
  })();
  return readyPromise;
}

export function evalTimeline(wIdx, mode, u) {
  if (!engine.blood || !engine.outPtr) return null;
  const t0 = performance.now();
  const n = engine.blood.blood_eval_timeline(wIdx, mode, u, engine.outPtr, 8);
  engine.lastStepUs = (performance.now() - t0) * 1000;
  if (n < 8) return null;
  const v = new Float64Array(engine.blood.memory.buffer, engine.outPtr, 8);
  return {
    chapter: Math.round(v[0]),
    localT: v[1],
    yearsAgo: v[2],
    editorialAt: v[3],
    expansion: v[4],
    spanShare: v[5],
    linearAt: v[6],
    logAt: v[7],
  };
}

export function chapterPos(wIdx, chapter, mode) {
  if (engine.blood) return engine.blood.blood_chapter_pos(wIdx, chapter, mode);
  return chapter / 8;
}

export function orbitInfo(wIdx, elapsedSec = 0) {
  if (!engine.blood) return { au: 0, periodYr: 0, ecc: 0, angle: 0 };
  return {
    au: engine.blood.blood_world_distance_au(wIdx),
    periodYr: engine.blood.blood_world_period_yr(wIdx),
    ecc: engine.blood.blood_world_ecc(wIdx),
    angle: engine.blood.blood_kepler_angle(wIdx, elapsedSec),
  };
}

export function initParticles(count = 240, seed = 2026) {
  if (!engine.blood) return 0;
  const n = Math.max(16, Math.min(800, count | 0));
  if (engine.partCount < n) {
    engine.partStatePtr = alloc(n * 9 * 8);
    engine.partOutPtr = alloc(n * 6 * 4);
  }
  if (!engine.partStatePtr || !engine.partOutPtr) return 0;
  const active =
    engine.blood.blood_particles_init(
      n,
      seed >>> 0,
      engine.partStatePtr,
      n * 9,
      engine.partOutPtr,
      n * 6
    ) >>> 0;
  engine.partCount = active;
  return active;
}

export function stepParticles(dt, elapsed, parallaxX = 0, parallaxY = 0) {
  if (!engine.blood || !engine.partCount || !engine.partStatePtr || !engine.partOutPtr) {
    return null;
  }
  const t0 = performance.now();
  const n = engine.partCount;
  const active =
    engine.blood.blood_particles_step(
      n,
      dt,
      elapsed,
      parallaxX,
      parallaxY,
      engine.partStatePtr,
      n * 9,
      engine.partOutPtr,
      n * 6
    ) >>> 0;
  engine.lastStepUs = (performance.now() - t0) * 1000;
  if (!active) return null;
  return {
    count: active,
    stride: 6,
    data: new Float32Array(engine.blood.memory.buffer, engine.partOutPtr, active * 6),
  };
}

export function auditMetrics() {
  const b = engine.blood;
  if (!b) return null;
  return {
    earthExpansion: b.blood_audit_earth_expansion(),
    lastVsFirst: b.blood_audit_earth_last_vs_first(),
    saturnGap: b.blood_audit_max_gap_share(7),
    medianDeepGap: b.blood_audit_median_deep_gap(),
    medianDatedGap: b.blood_audit_median_dated_gap(),
  };
}

export function benchmark(iterations = 50000) {
  if (!engine.blood || !engine.outPtr) return { iterations, bloodMs: null };
  let acc = 0;
  const t0 = performance.now();
  for (let i = 0; i < iterations; i += 1) {
    acc += engine.blood.blood_eval_timeline(i % 10, i % 3, (i % 1000) / 999, engine.outPtr, 8);
  }
  const bloodMs = performance.now() - t0;
  if (acc === -1) console.log(acc);
  return { iterations, bloodMs };
}

/* Formatting helpers --------------------------------------------------- */

export function formatBytes(n) {
  if (!n) return "—";
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KB`;
}

export function formatYearsAgo(years) {
  if (!Number.isFinite(years) || years <= 1) return "Today";
  if (years >= 1e9) return `${(years / 1e9).toFixed(2)} Ga ago`;
  if (years >= 1e6) return `${(years / 1e6).toFixed(years >= 1e8 ? 0 : 1)} Ma ago`;
  if (years >= 1e3) return `${(years / 1e3).toFixed(1)} ka ago`;
  return `${Math.round(years).toLocaleString("en-US")} yr ago`;
}

export function formatExpansion(mult) {
  if (!Number.isFinite(mult) || mult <= 0) return "—";
  if (mult >= 100) return `${Math.round(mult).toLocaleString("en-US")}×`;
  if (mult >= 10) return `${mult.toFixed(1)}×`;
  return `${mult.toFixed(2)}×`;
}

/* Theme manager (Paper / Observatory) ---------------------------------- */

export function getTheme() {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === "observatory" || saved === "paper") return saved;
  } catch {
    // ignore storage errors
  }
  return "paper";
}

export function applyTheme(theme) {
  const next = theme === "observatory" ? "observatory" : "paper";
  document.documentElement.dataset.theme = next;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", next === "observatory" ? "#080a0f" : "#fbfbf9");
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    // ignore
  }
  document.querySelectorAll("[data-theme-toggle]").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(next === "observatory"));
    const label = btn.querySelector(".theme-toggle__label");
    if (label) label.textContent = next === "observatory" ? "Paper" : "Observatory";
  });
  return next;
}

export function bindThemeToggle() {
  applyTheme(getTheme());
  document.querySelectorAll("[data-theme-toggle]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = getTheme() === "observatory" ? "paper" : "observatory";
      applyTheme(next);
    });
  });
}

/* Subtle Engine Inspector popover -------------------------------------- */

export function bindEngineInspector() {
  const pill = document.querySelector("#engine-pill");
  const panel = document.querySelector("#engine-panel");
  if (!pill || !panel) return;

  const renderPanel = (benchResult = null) => {
    const sz = engine.bloodBytes
      ? `${formatBytes(engine.bloodBytes)}${engine.bloodGzip ? ` (${formatBytes(engine.bloodGzip)} gz)` : ""}`
      : "—";
    const set = (k, v) => {
      const el = panel.querySelector(`[data-eng="${k}"]`);
      if (el) el.textContent = v;
    };
    set("blood-status", engine.blood ? "online" : "offline");
    set("blood-size", sz);
    set("load", `${engine.loadMs.toFixed(1)} ms`);
    if (benchResult && benchResult.bloodMs !== null) {
      set(
        "bench",
        `${benchResult.iterations.toLocaleString("en-US")} evals → ${benchResult.bloodMs.toFixed(2)} ms`
      );
    }
  };

  pill.addEventListener("click", () => {
    const open = panel.hidden;
    panel.hidden = !open;
    pill.setAttribute("aria-expanded", String(open));
    if (open) {
      renderPanel();
      if (!engine.bloodGzip) {
        computeGzipSize().then(() => {
          if (!panel.hidden) renderPanel();
        });
      }
    }
  });

  const benchBtn = panel.querySelector("[data-eng='run-bench']");
  if (benchBtn) {
    benchBtn.addEventListener("click", () => renderPanel(benchmark(50000)));
  }

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !panel.hidden) {
      panel.hidden = true;
      pill.setAttribute("aria-expanded", "false");
    }
  });

  document.addEventListener("pointerdown", (event) => {
    if (panel.hidden) return;
    if (!panel.contains(event.target) && !pill.contains(event.target)) {
      panel.hidden = true;
      pill.setAttribute("aria-expanded", "false");
    }
  });

  const pillText = pill.querySelector(".engine-pill__label");
  if (pillText) {
    pillText.textContent = engine.blood ? "Blood WASM" : "JS Fallback";
  }
  pill.classList.toggle("is-verified", Boolean(engine.blood));
  renderPanel();
}
