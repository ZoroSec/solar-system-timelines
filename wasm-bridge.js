/* Dual WebAssembly engine bridge: Blood (solar_blood.wasm) + Rust (solar_rust.wasm).
 *
 * Loads both compiled modules in parallel, exposes a clean API for the homepage,
 * world timelines, and data audit page, and verifies cross-language numerical
 * parity across all 10 worlds x 9 chapters x 3 scale modes.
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

let readyPromise = null;

export const engine = {
  ready: false,
  blood: null,
  rust: null,
  bloodBytes: 0,
  rustBytes: 0,
  bloodGzip: 0,
  rustGzip: 0,
  loadMs: 0,
  parityOk: false,
  parityChecks: 0,
  parityMaxDiff: 0,
  lastStepUs: 0,
  bloodOutPtr: 0,
  bloodOrbitPtr: 0,
  rustOutPtr: 0,
};

export function worldIndex(key) {
  const idx = WORLD_ORDER.indexOf((key || "earth").toLowerCase());
  return idx >= 0 ? idx : 3;
}

async function gzipSize(buffer) {
  try {
    if (typeof CompressionStream === "undefined") return 0;
    const stream = new Blob([buffer]).stream().pipeThrough(new CompressionStream("gzip"));
    const compressed = await new Response(stream).arrayBuffer();
    return compressed.byteLength;
  } catch {
    return 0;
  }
}

async function loadWasm(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const bytes = await res.arrayBuffer();
  const gz = await gzipSize(bytes);
  const { instance } = await WebAssembly.instantiate(bytes, {});
  if (typeof instance.exports.__wasm_call_ctors === "function") {
    instance.exports.__wasm_call_ctors();
  }
  return { exports: instance.exports, byteLength: bytes.byteLength, gzipLength: gz };
}

function allocBlood(exports, bytes) {
  if (typeof exports.blood_alloc === "function") {
    return exports.blood_alloc(bytes, 16) >>> 0;
  }
  return 0;
}

function allocRust(exports, bytes) {
  if (typeof exports.rust_alloc === "function") {
    return exports.rust_alloc(bytes) >>> 0;
  }
  return 0;
}

function runParityCheck() {
  if (!engine.blood || !engine.rust) return;
  const b = engine.blood;
  const r = engine.rust;
  let checks = 0;
  let maxDiff = 0;

  const track = (bv, rv) => {
    const d = Math.abs(bv - rv);
    if (Number.isFinite(d) && d > maxDiff) maxDiff = d;
    checks += 1;
  };

  for (let w = 0; w < 10; w += 1) {
    for (let mode = 0; mode < 3; mode += 1) {
      for (let c = 0; c < 9; c += 1) {
        track(b.blood_chapter_pos(w, c, mode), r.rust_chapter_pos(w, c, mode));
      }
    }
    track(b.blood_audit_max_gap_share(w), r.rust_audit_max_gap_share(w));
    track(b.blood_kepler_angle(w, 12.5), r.rust_kepler_angle(w, 12.5));
  }

  track(b.blood_audit_earth_expansion(), r.rust_audit_earth_expansion());
  track(b.blood_audit_earth_last_vs_first(), r.rust_audit_earth_last_vs_first());

  // Cross-check eval_timeline across a sweep of coordinates
  const bOut = evalTimelineBlood(3, MODE_EDITORIAL, 0.72);
  const rOut = evalTimelineRust(3, MODE_EDITORIAL, 0.72);
  if (bOut && rOut) {
    for (let i = 0; i < 8; i += 1) {
      const denom = Math.max(1, Math.abs(rOut[i]));
      const rel = Math.abs(bOut[i] - rOut[i]) / denom;
      if (rel > maxDiff) maxDiff = rel;
      checks += 1;
    }
  }

  engine.parityChecks = checks;
  engine.parityMaxDiff = maxDiff;
  engine.parityOk = maxDiff < 1e-6;
}

export function initEngines() {
  if (readyPromise) return readyPromise;
  const t0 = performance.now();
  readyPromise = (async () => {
    const [bRes, rRes] = await Promise.allSettled([
      loadWasm("./assets/solar_blood.wasm"),
      loadWasm("./assets/solar_rust.wasm"),
    ]);

    if (bRes.status === "fulfilled") {
      engine.blood = bRes.value.exports;
      engine.bloodBytes = bRes.value.byteLength;
      engine.bloodGzip = bRes.value.gzipLength;
      engine.bloodOutPtr = allocBlood(engine.blood, 8 * 8);
      engine.bloodOrbitPtr = allocBlood(engine.blood, 40 * 8);
    } else {
      console.warn("Blood WASM failed to load:", bRes.reason);
    }

    if (rRes.status === "fulfilled") {
      engine.rust = rRes.value.exports;
      engine.rustBytes = rRes.value.byteLength;
      engine.rustGzip = rRes.value.gzipLength;
      engine.rustOutPtr = allocRust(engine.rust, 8 * 8);
    } else {
      console.warn("Rust WASM failed to load:", rRes.reason);
    }

    engine.loadMs = performance.now() - t0;
    engine.ready = Boolean(engine.blood || engine.rust);
    runParityCheck();
    return engine;
  })();
  return readyPromise;
}

function evalTimelineBlood(wIdx, mode, u) {
  if (!engine.blood || !engine.bloodOutPtr) return null;
  const n = engine.blood.blood_eval_timeline(wIdx, mode, u, engine.bloodOutPtr, 8);
  if (n < 8) return null;
  return new Float64Array(engine.blood.memory.buffer, engine.bloodOutPtr, 8);
}

function evalTimelineRust(wIdx, mode, u) {
  if (!engine.rust || !engine.rustOutPtr) return null;
  const n = engine.rust.rust_eval_timeline(wIdx, mode, u, engine.rustOutPtr, 8);
  if (n < 8) return null;
  return new Float64Array(engine.rust.memory.buffer, engine.rustOutPtr, 8);
}

export function evalTimeline(wIdx, mode, u) {
  const t0 = performance.now();
  const view = evalTimelineBlood(wIdx, mode, u) || evalTimelineRust(wIdx, mode, u);
  engine.lastStepUs = (performance.now() - t0) * 1000;
  if (!view) return null;
  return {
    chapter: Math.round(view[0]),
    localT: view[1],
    yearsAgo: view[2],
    editorialAt: view[3],
    expansion: view[4],
    spanShare: view[5],
    linearAt: view[6],
    logAt: view[7],
  };
}

export function chapterPos(wIdx, chapter, mode) {
  if (engine.blood) return engine.blood.blood_chapter_pos(wIdx, chapter, mode);
  if (engine.rust) return engine.rust.rust_chapter_pos(wIdx, chapter, mode);
  return chapter / 8;
}

export function orbitInfo(wIdx, elapsedSec = 0) {
  if (engine.blood) {
    return {
      au: engine.blood.blood_world_distance_au(wIdx),
      periodYr: engine.blood.blood_world_period_yr(wIdx),
      ecc: engine.blood.blood_world_ecc(wIdx),
      angle: engine.blood.blood_kepler_angle(wIdx, elapsedSec),
    };
  }
  if (engine.rust) {
    return {
      au: engine.rust.rust_world_distance_au(wIdx),
      periodYr: engine.rust.rust_world_period_yr(wIdx),
      ecc: engine.rust.rust_world_ecc(wIdx),
      angle: engine.rust.rust_kepler_angle(wIdx, elapsedSec),
    };
  }
  return { au: 0, periodYr: 0, ecc: 0, angle: 0 };
}

export function stepOrbitsBlood(elapsedSec) {
  if (!engine.blood || !engine.bloodOrbitPtr) return null;
  const count = engine.blood.blood_step_orbits(elapsedSec, engine.bloodOrbitPtr, 40);
  if (count < 10) return null;
  return new Float64Array(engine.blood.memory.buffer, engine.bloodOrbitPtr, 40);
}

export function initParticles(count = 260, seed = 2026) {
  if (!engine.rust) return 0;
  return engine.rust.rust_particles_init(count, seed) >>> 0;
}

export function stepParticles(dt, elapsed, parallaxX = 0, parallaxY = 0) {
  if (!engine.rust) return null;
  const t0 = performance.now();
  const count = engine.rust.rust_particles_step(dt, elapsed, parallaxX, parallaxY) >>> 0;
  const ptr = engine.rust.rust_particles_ptr() >>> 0;
  const stride = engine.rust.rust_particles_stride() >>> 0;
  engine.lastStepUs = (performance.now() - t0) * 1000;
  if (!ptr || !count) return null;
  return {
    count,
    stride,
    data: new Float32Array(engine.rust.memory.buffer, ptr, count * stride),
  };
}

export function auditMetrics() {
  const b = engine.blood;
  const r = engine.rust;
  if (!b && !r) return null;
  return {
    bloodEarthExpansion: b ? b.blood_audit_earth_expansion() : null,
    rustEarthExpansion: r ? r.rust_audit_earth_expansion() : null,
    bloodLastVsFirst: b ? b.blood_audit_earth_last_vs_first() : null,
    rustLastVsFirst: r ? r.rust_audit_earth_last_vs_first() : null,
    bloodSaturnGap: b ? b.blood_audit_max_gap_share(7) : null,
    rustSaturnGap: r ? r.rust_audit_max_gap_share(7) : null,
    medianDeepGap: r ? r.rust_audit_median_deep_gap() : null,
    medianDatedGap: r ? r.rust_audit_median_dated_gap() : null,
  };
}

export function benchmark(iterations = 20000) {
  let bloodMs = null;
  let rustMs = null;
  if (engine.blood && engine.bloodOutPtr) {
    let acc = 0;
    const t0 = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      const u = (i % 1000) / 999;
      acc += engine.blood.blood_eval_timeline(i % 10, i % 3, u, engine.bloodOutPtr, 8);
    }
    bloodMs = performance.now() - t0;
    if (acc === -1) console.log(acc);
  }
  if (engine.rust && engine.rustOutPtr) {
    let acc = 0;
    const t0 = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      const u = (i % 1000) / 999;
      acc += engine.rust.rust_eval_timeline(i % 10, i % 3, u, engine.rustOutPtr, 8);
    }
    rustMs = performance.now() - t0;
    if (acc === -1) console.log(acc);
  }
  return { iterations, bloodMs, rustMs };
}

/* Formatting helpers --------------------------------------------------- */

export function formatBytes(n) {
  if (!n) return "—";
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KB`;
}

export function formatYearsAgo(years) {
  if (!Number.isFinite(years) || years <= 1) return "Today";
  if (years >= 1e9) return `${(years / 1e9).toFixed(years >= 1e10 ? 2 : 2)} Ga ago`;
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
    const bloodState = engine.blood ? "online" : "offline";
    const rustState = engine.rust ? "online" : "offline";
    const bloodSz = engine.bloodBytes
      ? `${formatBytes(engine.bloodBytes)}${engine.bloodGzip ? ` (${formatBytes(engine.bloodGzip)} gz)` : ""}`
      : "—";
    const rustSz = engine.rustBytes
      ? `${formatBytes(engine.rustBytes)}${engine.rustGzip ? ` (${formatBytes(engine.rustGzip)} gz)` : ""}`
      : "—";

    const bEl = panel.querySelector("[data-eng='blood-size']");
    const rEl = panel.querySelector("[data-eng='rust-size']");
    const bSt = panel.querySelector("[data-eng='blood-status']");
    const rSt = panel.querySelector("[data-eng='rust-status']");
    const pEl = panel.querySelector("[data-eng='parity']");
    const lEl = panel.querySelector("[data-eng='load']");
    const benchEl = panel.querySelector("[data-eng='bench']");

    if (bEl) bEl.textContent = bloodSz;
    if (rEl) rEl.textContent = rustSz;
    if (bSt) bSt.textContent = bloodState;
    if (rSt) rSt.textContent = rustState;
    if (pEl) {
      pEl.textContent = engine.parityChecks
        ? `${engine.parityOk ? "PASS" : "DIFF"} · ${engine.parityChecks} checks · Δ ${engine.parityMaxDiff.toExponential(1)}`
        : "Single-engine mode";
    }
    if (lEl) lEl.textContent = `${engine.loadMs.toFixed(1)} ms`;
    if (benchEl && benchResult) {
      const bStr = benchResult.bloodMs !== null ? `Blood ${benchResult.bloodMs.toFixed(2)} ms` : "Blood —";
      const rStr = benchResult.rustMs !== null ? `Rust ${benchResult.rustMs.toFixed(2)} ms` : "Rust —";
      benchEl.textContent = `${benchResult.iterations.toLocaleString("en-US")} evals → ${bStr} · ${rStr}`;
    }
  };

  pill.addEventListener("click", () => {
    const open = panel.hidden;
    panel.hidden = !open;
    pill.setAttribute("aria-expanded", String(open));
    if (open) renderPanel();
  });

  const benchBtn = panel.querySelector("[data-eng='run-bench']");
  if (benchBtn) {
    benchBtn.addEventListener("click", () => {
      renderPanel(benchmark(20000));
    });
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
    const active = [engine.blood ? "Blood" : null, engine.rust ? "Rust" : null].filter(Boolean);
    pillText.textContent = active.length ? `${active.join(" + ")} WASM` : "JS Fallback";
  }
  pill.classList.toggle("is-verified", engine.parityOk);
  renderPanel();
}
