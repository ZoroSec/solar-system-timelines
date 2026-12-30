/* Ambient cosmic starfield & ecliptic dust renderer.
 * Positions, twinkle, parallax, and depth are stepped zero-GC inside
 * Rust WebAssembly (solar_rust.wasm) and painted onto a lightweight 2D canvas.
 */

import { initParticles, stepParticles, getTheme } from "./wasm-bridge.js";

export function startStarfield(canvas, { count = 240, seed = 2026 } = {}) {
  if (!canvas) return () => {};
  const ctx = canvas.getContext("2d");
  if (!ctx) return () => {};

  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const activeCount = initParticles(count, seed);
  if (!activeCount) return () => {};

  let width = 0;
  let height = 0;
  let dpr = 1;
  let targetPx = 0;
  let targetPy = 0;
  let px = 0;
  let py = 0;
  let rafId = 0;
  let lastNow = performance.now();
  let elapsed = 0;
  let disposed = false;

  const resize = () => {
    dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    width = Math.max(1, window.innerWidth);
    height = Math.max(1, window.innerHeight);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };

  const onPointer = (event) => {
    if (event.pointerType === "touch") return;
    targetPx = (event.clientX / Math.max(1, width) - 0.5) * 2;
    targetPy = (event.clientY / Math.max(1, height) - 0.5) * 2;
  };

  const drawFrame = (dt) => {
    px += (targetPx - px) * Math.min(1, dt * 3.5);
    py += (targetPy - py) * Math.min(1, dt * 3.5);

    const frame = stepParticles(reduced ? 0 : dt, elapsed, px, py);
    if (!frame) return;

    ctx.clearRect(0, 0, width, height);
    const dark = getTheme() === "observatory";
    const { data, count: n, stride } = frame;

    for (let i = 0; i < n; i += 1) {
      const o = i * stride;
      const x = data[o] * width;
      const y = data[o + 1] * height;
      const size = data[o + 3];
      const alpha = data[o + 4];
      const temp = data[o + 5];

      if (dark) {
        // Cool blue-white to warm amber-gold stars in Observatory mode
        const r = Math.round(205 + 50 * temp);
        const g = Math.round(215 + 10 * temp);
        const b = Math.round(255 - 85 * temp);
        ctx.fillStyle = `rgba(${r},${g},${b},${(alpha * 0.78).toFixed(3)})`;
      } else {
        // Delicate warm-ink and amber-rust archival dust in Gallery Paper mode
        const isWarm = temp > 0.72;
        if (isWarm) {
          ctx.fillStyle = `rgba(178,84,43,${(alpha * 0.22).toFixed(3)})`;
        } else {
          ctx.fillStyle = `rgba(23,23,20,${(alpha * 0.14).toFixed(3)})`;
        }
      }

      ctx.beginPath();
      ctx.arc(x, y, size * (dark ? 0.92 : 0.78), 0, Math.PI * 2);
      ctx.fill();
    }
  };

  const loop = (now) => {
    if (disposed) return;
    const dt = Math.min(0.05, Math.max(0, (now - lastNow) / 1000));
    lastNow = now;
    if (!reduced) elapsed += dt;
    drawFrame(dt);
    if (!reduced) rafId = requestAnimationFrame(loop);
  };

  resize();
  drawFrame(0);
  window.addEventListener("resize", resize);
  window.addEventListener("pointermove", onPointer, { passive: true });

  if (!reduced) {
    rafId = requestAnimationFrame(loop);
  }

  return () => {
    disposed = true;
    if (rafId) cancelAnimationFrame(rafId);
    window.removeEventListener("resize", resize);
    window.removeEventListener("pointermove", onPointer);
  };
}
