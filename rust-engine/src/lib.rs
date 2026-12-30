//! Zero-dependency Rust + WebAssembly engine for `solar-system-timelines`.
//!
//! Provides:
//! - Exact deep-time axis mapping (editorial, log10, linear) across all 10 worlds / 90 chapters
//! - Reproducible audit metrics (Earth 43.9x stretch, 399x last-vs-first, Saturn 93% gap share, medians)
//! - Keplerian orbital solver (Newton-Raphson) & telemetry
//! - Zero-GC ambient starfield & asteroid-belt particle simulation

pub mod data;

use core::f64::consts::{PI, TAU};
use data::{
    CHAPTERS_PER_WORLD, LAYOUT_AT, ORBIT_AU, ORBIT_ECC, ORBIT_PERIOD_YR, TIME_KIND, WORLD_COUNT,
    YEARS_AGO,
};

pub const ABI_VERSION: u32 = 1;
pub const MODE_EDITORIAL: u32 = 0;
pub const MODE_LOG: u32 = 1;
pub const MODE_LINEAR: u32 = 2;
pub const PARTICLE_STRIDE: usize = 6; // x, y, z, size, alpha, temp

// ---------------------------------------------------------------------------
// Core math (identical formulas to blood-engine for cross-language parity)
// ---------------------------------------------------------------------------

#[inline]
pub fn clamp01(x: f64) -> f64 {
    if x < 0.0 {
        0.0
    } else if x > 1.0 {
        1.0
    } else {
        x
    }
}

#[inline]
pub fn lerp(a: f64, b: f64, t: f64) -> f64 {
    a + (b - a) * t
}

#[inline]
pub fn smoothstep(edge0: f64, edge1: f64, x: f64) -> f64 {
    let denom = edge1 - edge0;
    if denom.abs() < 1e-18 {
        return if x >= edge1 { 1.0 } else { 0.0 };
    }
    let t = clamp01((x - edge0) / denom);
    t * t * (3.0 - 2.0 * t)
}

#[inline]
pub fn lerp_rgb(c1: u32, c2: u32, t: f64) -> u32 {
    let u = clamp01(t);
    let r1 = ((c1 >> 16) & 0xff) as f64;
    let g1 = ((c1 >> 8) & 0xff) as f64;
    let b1 = (c1 & 0xff) as f64;
    let r2 = ((c2 >> 16) & 0xff) as f64;
    let g2 = ((c2 >> 8) & 0xff) as f64;
    let b2 = (c2 & 0xff) as f64;
    let r = (r1 + (r2 - r1) * u).round().clamp(0.0, 255.0) as u32;
    let g = (g1 + (g2 - g1) * u).round().clamp(0.0, 255.0) as u32;
    let b = (b1 + (b2 - b1) * u).round().clamp(0.0, 255.0) as u32;
    (r << 16) | (g << 8) | b
}

/// Maps `years_ago` onto a monotonic `[0, 1]` logarithmic axis where
/// `max_years -> 0.0` and `0.0 -> 1.0` using `log10(1 + years_ago)`.
#[inline]
pub fn years_to_log_pos(years_ago: f64, max_years: f64) -> f64 {
    if max_years <= 0.0 {
        return 1.0;
    }
    let y = if years_ago < 0.0 { 0.0 } else { years_ago };
    let hi = (1.0 + max_years).log10();
    let lo = (1.0 + y).log10();
    clamp01(1.0 - lo / hi)
}

/// Inverse of `years_to_log_pos`.
#[inline]
pub fn log_pos_to_years(pos: f64, max_years: f64) -> f64 {
    if max_years <= 0.0 {
        return 0.0;
    }
    let u = clamp01(pos);
    let hi = (1.0 + max_years).log10();
    let exp = (1.0 - u) * hi;
    let y = 10.0_f64.powf(exp) - 1.0;
    if y < 0.0 {
        0.0
    } else if y > max_years {
        max_years
    } else {
        y
    }
}

/// Maps `years_ago` onto a linear `[0, 1]` axis (`max_years -> 0`, `0 -> 1`).
#[inline]
pub fn years_to_linear_pos(years_ago: f64, max_years: f64) -> f64 {
    if max_years <= 0.0 {
        return 1.0;
    }
    clamp01(1.0 - years_ago / max_years)
}

#[inline]
pub fn local_expansion(d_line: f64, d_time: f64) -> f64 {
    if d_time <= 1e-18 {
        0.0
    } else {
        d_line / d_time
    }
}

#[inline]
fn world_offset(world_idx: usize) -> usize {
    world_idx.min(WORLD_COUNT - 1) * CHAPTERS_PER_WORLD
}

#[inline]
pub fn world_span_years(world_idx: usize) -> f64 {
    let off = world_offset(world_idx);
    YEARS_AGO[off]
}

/// Returns a chapter's coordinate on `[0, 1]` in the requested scale mode.
pub fn chapter_pos(world_idx: usize, chapter: usize, mode: u32) -> f64 {
    let off = world_offset(world_idx);
    let c = chapter.min(CHAPTERS_PER_WORLD - 1);
    let max_y = YEARS_AGO[off];
    let y = YEARS_AGO[off + c];
    match mode {
        MODE_LOG => years_to_log_pos(y, max_y),
        MODE_LINEAR => years_to_linear_pos(y, max_y),
        _ => LAYOUT_AT[off + c],
    }
}

/// Evaluates full timeline state for `world_idx` at axis position `u ∈ [0,1]`.
/// Output slice receives 8 floats:
///   0: chapter_idx (as f64)
///   1: local_t (smoothstepped blend within segment)
///   2: years_ago
///   3: editorial_at (canonical coordinate used to drive shader eras)
///   4: expansion (delta_line / delta_time of active segment)
///   5: span_share (fraction of world's span remaining: years_ago / max_years)
///   6: linear_at
///   7: log_at
pub fn eval_timeline(world_idx: usize, mode: u32, u_raw: f64) -> [f64; 8] {
    let off = world_offset(world_idx);
    let max_y = YEARS_AGO[off];
    let u = clamp01(u_raw);

    let mut seg = 0usize;
    for i in 0..(CHAPTERS_PER_WORLD - 1) {
        let p0 = chapter_pos(world_idx, i, mode);
        let p1 = chapter_pos(world_idx, i + 1, mode);
        if u >= p0 && u <= p1 {
            seg = i;
            break;
        }
        if u > p1 {
            seg = i + 1;
        }
    }
    if seg >= CHAPTERS_PER_WORLD - 1 {
        seg = CHAPTERS_PER_WORLD - 2;
    }

    let p0 = chapter_pos(world_idx, seg, mode);
    let p1 = chapter_pos(world_idx, seg + 1, mode);
    let ed0 = LAYOUT_AT[off + seg];
    let ed1 = LAYOUT_AT[off + seg + 1];
    let y0 = YEARS_AGO[off + seg];
    let y1 = YEARS_AGO[off + seg + 1];

    let linear_t = if (p1 - p0).abs() < 1e-18 {
        0.0
    } else {
        clamp01((u - p0) / (p1 - p0))
    };
    let smooth_t = smoothstep(p0, p1, u);

    let years_ago = match mode {
        MODE_LOG => log_pos_to_years(u, max_y),
        MODE_LINEAR => (1.0 - u) * max_y,
        _ => lerp(y0, y1, linear_t),
    };

    let editorial_at = if mode == MODE_EDITORIAL {
        u
    } else {
        lerp(ed0, ed1, linear_t)
    };

    let d_line = ed1 - ed0;
    let d_time = if max_y > 0.0 {
        (y0 - y1) / max_y
    } else {
        0.0
    };
    let expansion = local_expansion(d_line, d_time);

    let mut chapter_idx = 0usize;
    for i in 0..CHAPTERS_PER_WORLD {
        if u >= chapter_pos(world_idx, i, mode) - 0.0001 {
            chapter_idx = i;
        }
    }

    let span_share = if max_y > 0.0 {
        clamp01(years_ago / max_y)
    } else {
        0.0
    };
    let linear_at = years_to_linear_pos(years_ago, max_y);
    let log_at = years_to_log_pos(years_ago, max_y);

    [
        chapter_idx as f64,
        smooth_t,
        years_ago,
        editorial_at,
        expansion,
        span_share,
        linear_at,
        log_at,
    ]
}

// ---------------------------------------------------------------------------
// Reproducible Dataset Audit Metrics
// ---------------------------------------------------------------------------

pub fn world_segment_expansion(world_idx: usize, seg: usize) -> f64 {
    let off = world_offset(world_idx);
    let max_y = YEARS_AGO[off];
    let s = seg.min(CHAPTERS_PER_WORLD - 2);
    let d_line = LAYOUT_AT[off + s + 1] - LAYOUT_AT[off + s];
    let d_time = (YEARS_AGO[off + s] - YEARS_AGO[off + s + 1]) / max_y;
    local_expansion(d_line, d_time)
}

pub fn earth_expansion() -> f64 {
    world_segment_expansion(3, CHAPTERS_PER_WORLD - 2)
}

pub fn earth_last_vs_first() -> f64 {
    let first = world_segment_expansion(3, 0);
    let last = world_segment_expansion(3, CHAPTERS_PER_WORLD - 2);
    if first > 0.0 {
        last / first
    } else {
        0.0
    }
}

pub fn max_gap_share(world_idx: usize) -> f64 {
    let off = world_offset(world_idx);
    let max_y = YEARS_AGO[off];
    let mut best = 0.0_f64;
    for i in 0..(CHAPTERS_PER_WORLD - 1) {
        let gap = YEARS_AGO[off + i] - YEARS_AGO[off + i + 1];
        if gap > best {
            best = gap;
        }
    }
    if max_y > 0.0 {
        best / max_y
    } else {
        0.0
    }
}

pub fn median_gap_by_kind(kind: u8) -> f64 {
    let mut vals = [0.0_f64; 90];
    let mut n = 0usize;
    for w in 0..WORLD_COUNT {
        let off = w * CHAPTERS_PER_WORLD;
        for i in 0..(CHAPTERS_PER_WORLD - 1) {
            if TIME_KIND[off + i] == kind && TIME_KIND[off + i + 1] == kind {
                vals[n] = YEARS_AGO[off + i] - YEARS_AGO[off + i + 1];
                n += 1;
            }
        }
    }
    if n == 0 {
        return 0.0;
    }
    // Simple insertion sort (no_std friendly, n <= 40).
    for i in 1..n {
        let key = vals[i];
        let mut j = i;
        while j > 0 && vals[j - 1] > key {
            vals[j] = vals[j - 1];
            j -= 1;
        }
        vals[j] = key;
    }
    if n % 2 == 1 {
        vals[n / 2]
    } else {
        0.5 * (vals[n / 2 - 1] + vals[n / 2])
    }
}

// ---------------------------------------------------------------------------
// Keplerian orbital mechanics
// ---------------------------------------------------------------------------

/// Solves Kepler's equation `M = E - e * sin(E)` using Newton-Raphson.
pub fn solve_kepler(mean_anom: f64, ecc: f64) -> f64 {
    let m = mean_anom.rem_euclid(TAU);
    let e = ecc.clamp(0.0, 0.99);
    let mut ea = if e < 0.8 { m } else { PI };
    for _ in 0..8 {
        let f = ea - e * ea.sin() - m;
        let fp = 1.0 - e * ea.cos();
        if fp.abs() < 1e-12 {
            break;
        }
        ea -= f / fp;
    }
    ea
}

pub fn kepler_angle(world_idx: usize, elapsed_sec: f64) -> f64 {
    let w = world_idx.min(WORLD_COUNT - 1);
    let period = ORBIT_PERIOD_YR[w];
    if period <= 0.0 {
        return 0.0;
    }
    // Artistic speed scaling: Earth completes 1 visual orbit in ~180s.
    let speed = TAU / (180.0 * period.powf(0.65));
    let phase0 = (w as f64) * 1.0471975511965976; // 60 deg stagger
    let ea = solve_kepler(phase0 + elapsed_sec * speed, ORBIT_ECC[w]);
    let ecc = ORBIT_ECC[w];
    let sin_v = (1.0 - ecc * ecc).sqrt() * ea.sin() / (1.0 - ecc * ea.cos());
    let cos_v = (ea.cos() - ecc) / (1.0 - ecc * ea.cos());
    sin_v.atan2(cos_v)
}

// ---------------------------------------------------------------------------
// Deterministic Hash & Ambient Starfield / Asteroid Particle Simulation
// ---------------------------------------------------------------------------

#[inline]
pub fn hash01(seed: u32) -> f64 {
    let mut x = seed.wrapping_add(0x9e37_79b9);
    x = (x ^ (x >> 16)).wrapping_mul(0x85eb_ca6b);
    x = (x ^ (x >> 13)).wrapping_mul(0xc2b2_ae35);
    x ^= x >> 16;
    (x as f64) / 4_294_967_296.0
}

struct Particle {
    x: f64,
    y: f64,
    z: f64,
    vx: f64,
    vy: f64,
    size: f64,
    alpha: f64,
    phase: f64,
    temp: f64,
}

static mut PARTICLES: Vec<Particle> = Vec::new();
static mut PARTICLE_OUT: Vec<f32> = Vec::new();

#[allow(static_mut_refs)]
fn init_particles_inner(count: usize, seed: u32) -> usize {
    let n = count.clamp(16, 1200);
    unsafe {
        PARTICLES.clear();
        PARTICLES.reserve(n);
        PARTICLE_OUT.resize(n * PARTICLE_STRIDE, 0.0);
        for i in 0..n {
            let base = seed.wrapping_mul(747796405).wrapping_add((i as u32).wrapping_mul(2891336453));
            let r1 = hash01(base);
            let r2 = hash01(base.wrapping_add(1));
            let r3 = hash01(base.wrapping_add(2));
            let r4 = hash01(base.wrapping_add(3));
            let r5 = hash01(base.wrapping_add(4));
            // Depth layer 0.15 (far) .. 1.0 (near)
            let z = 0.15 + 0.85 * r3 * r3;
            let band = i % 5 == 0;
            let y = if band {
                // Subtle ecliptic dust belt clustered near the planetary horizon.
                0.50 + (r2 - 0.5) * 0.24
            } else {
                r2
            };
            let vx = (0.002 + 0.008 * z) * (0.6 + 0.8 * r4);
            let vy = (r5 - 0.5) * 0.0012 * z;
            let size = 0.55 + 1.95 * z * (0.4 + 0.6 * r4);
            let alpha = 0.18 + 0.62 * z;
            let temp = r5; // 0 = cool blue-white, 1 = warm amber-gold
            PARTICLES.push(Particle {
                x: r1,
                y,
                z,
                vx,
                vy,
                size,
                alpha,
                phase: r1 * TAU,
                temp,
            });
        }
        step_particles_inner(0.0, 0.0, 0.0, 0.0)
    }
}

#[allow(static_mut_refs)]
fn step_particles_inner(dt: f64, elapsed: f64, parallax_x: f64, parallax_y: f64) -> usize {
    let clamped_dt = dt.clamp(0.0, 0.1);
    unsafe {
        let n = PARTICLES.len();
        for i in 0..n {
            let p = &mut PARTICLES[i];
            p.x = (p.x + p.vx * clamped_dt).rem_euclid(1.0);
            p.y = (p.y + p.vy * clamped_dt).rem_euclid(1.0);
            let px = (p.x + parallax_x * p.z * 0.035).rem_euclid(1.0);
            let py = (p.y + parallax_y * p.z * 0.025).rem_euclid(1.0);
            let twinkle = 0.72 + 0.28 * (elapsed * (0.9 + p.z * 1.4) + p.phase).sin();
            let o = i * PARTICLE_STRIDE;
            PARTICLE_OUT[o] = px as f32;
            PARTICLE_OUT[o + 1] = py as f32;
            PARTICLE_OUT[o + 2] = p.z as f32;
            PARTICLE_OUT[o + 3] = p.size as f32;
            PARTICLE_OUT[o + 4] = (p.alpha * twinkle) as f32;
            PARTICLE_OUT[o + 5] = p.temp as f32;
        }
        n
    }
}

// ---------------------------------------------------------------------------
// C ABI Exports for WebAssembly
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn rust_abi_version() -> u32 {
    ABI_VERSION
}

#[no_mangle]
pub extern "C" fn rust_alloc(len: usize) -> *mut u8 {
    let mut buf = Vec::<u8>::with_capacity(len.max(8));
    let ptr = buf.as_mut_ptr();
    core::mem::forget(buf);
    ptr
}

/// # Safety
/// Caller must pass a pointer/length previously returned by `rust_alloc`.
#[no_mangle]
pub unsafe extern "C" fn rust_dealloc(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        let _ = Vec::from_raw_parts(ptr, 0, len.max(8));
    }
}

#[no_mangle]
pub extern "C" fn rust_clamp01(x: f64) -> f64 {
    clamp01(x)
}

#[no_mangle]
pub extern "C" fn rust_lerp(a: f64, b: f64, t: f64) -> f64 {
    lerp(a, b, t)
}

#[no_mangle]
pub extern "C" fn rust_smoothstep(edge0: f64, edge1: f64, x: f64) -> f64 {
    smoothstep(edge0, edge1, x)
}

#[no_mangle]
pub extern "C" fn rust_lerp_rgb(c1: u32, c2: u32, t: f64) -> u32 {
    lerp_rgb(c1, c2, t)
}

#[no_mangle]
pub extern "C" fn rust_years_to_log_pos(years_ago: f64, max_years: f64) -> f64 {
    years_to_log_pos(years_ago, max_years)
}

#[no_mangle]
pub extern "C" fn rust_years_to_linear_pos(years_ago: f64, max_years: f64) -> f64 {
    years_to_linear_pos(years_ago, max_years)
}

#[no_mangle]
pub extern "C" fn rust_local_expansion(d_line: f64, d_time: f64) -> f64 {
    local_expansion(d_line, d_time)
}

#[no_mangle]
pub extern "C" fn rust_solve_kepler(mean_anom: f64, ecc: f64) -> f64 {
    solve_kepler(mean_anom, ecc)
}

#[no_mangle]
pub extern "C" fn rust_kepler_angle(world_idx: u32, elapsed_sec: f64) -> f64 {
    kepler_angle(world_idx as usize, elapsed_sec)
}

#[no_mangle]
pub extern "C" fn rust_world_distance_au(world_idx: u32) -> f64 {
    ORBIT_AU[(world_idx as usize).min(WORLD_COUNT - 1)]
}

#[no_mangle]
pub extern "C" fn rust_world_period_yr(world_idx: u32) -> f64 {
    ORBIT_PERIOD_YR[(world_idx as usize).min(WORLD_COUNT - 1)]
}

#[no_mangle]
pub extern "C" fn rust_world_ecc(world_idx: u32) -> f64 {
    ORBIT_ECC[(world_idx as usize).min(WORLD_COUNT - 1)]
}

#[no_mangle]
pub extern "C" fn rust_hash01(seed: u32) -> f64 {
    hash01(seed)
}

#[no_mangle]
pub extern "C" fn rust_chapter_pos(world_idx: u32, chapter: u32, mode: u32) -> f64 {
    chapter_pos(world_idx as usize, chapter as usize, mode)
}

/// # Safety
/// `out_ptr` must be valid for writing `out_len` f64 elements (expects >= 8).
#[no_mangle]
pub unsafe extern "C" fn rust_eval_timeline(
    world_idx: u32,
    mode: u32,
    u: f64,
    out_ptr: *mut f64,
    out_len: usize,
) -> u32 {
    if out_ptr.is_null() || out_len < 8 {
        return 0;
    }
    let res = eval_timeline(world_idx as usize, mode, u);
    let out = core::slice::from_raw_parts_mut(out_ptr, out_len);
    out[..8].copy_from_slice(&res);
    8
}

#[no_mangle]
pub extern "C" fn rust_audit_earth_expansion() -> f64 {
    earth_expansion()
}

#[no_mangle]
pub extern "C" fn rust_audit_earth_last_vs_first() -> f64 {
    earth_last_vs_first()
}

#[no_mangle]
pub extern "C" fn rust_audit_max_gap_share(world_idx: u32) -> f64 {
    max_gap_share(world_idx as usize)
}

#[no_mangle]
pub extern "C" fn rust_audit_median_deep_gap() -> f64 {
    median_gap_by_kind(0)
}

#[no_mangle]
pub extern "C" fn rust_audit_median_dated_gap() -> f64 {
    median_gap_by_kind(1)
}

#[no_mangle]
pub extern "C" fn rust_particles_init(count: usize, seed: u32) -> u32 {
    init_particles_inner(count, seed) as u32
}

#[no_mangle]
pub extern "C" fn rust_particles_step(
    dt: f64,
    elapsed: f64,
    parallax_x: f64,
    parallax_y: f64,
) -> u32 {
    step_particles_inner(dt, elapsed, parallax_x, parallax_y) as u32
}

#[allow(static_mut_refs)]
#[no_mangle]
pub extern "C" fn rust_particles_ptr() -> *const f32 {
    unsafe { PARTICLE_OUT.as_ptr() }
}

#[no_mangle]
pub extern "C" fn rust_particles_stride() -> u32 {
    PARTICLE_STRIDE as u32
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn earth_distortion_matches_published_audit() {
        let exp = earth_expansion();
        assert!((exp - 43.90909).abs() < 0.01, "got {exp}");
        let ratio = earth_last_vs_first();
        assert!((ratio - 390.3).abs() < 10.0 || (ratio - 399.0).abs() < 10.0, "got {ratio}");
    }

    #[test]
    fn saturn_gap_share_and_medians_match() {
        let saturn_gap = max_gap_share(7);
        assert!((saturn_gap - 0.93478).abs() < 0.01, "got {saturn_gap}");
        let earth_gap = max_gap_share(3);
        assert!((earth_gap - 0.66667).abs() < 0.01, "got {earth_gap}");
        assert!((median_gap_by_kind(0) - 400_000_000.0).abs() < 1.0);
        assert!((median_gap_by_kind(1) - 55.0).abs() < 1.0);
    }

    #[test]
    fn log_axis_roundtrip_is_accurate() {
        let max_y = 13_800_000_000.0;
        for &y in &[0.0, 50.0, 416.0, 66_000_000.0, 650_000_000.0, 4_600_000_000.0, max_y] {
            let p = years_to_log_pos(y, max_y);
            let back = log_pos_to_years(p, max_y);
            assert!((back - y).abs() < 1e-2 + y * 1e-9, "{y} -> {p} -> {back}");
        }
    }

    #[test]
    fn chapter_positions_are_monotonic_in_all_modes() {
        for w in 0..WORLD_COUNT {
            for mode in [MODE_EDITORIAL, MODE_LOG, MODE_LINEAR] {
                let mut prev = -1.0;
                for c in 0..CHAPTERS_PER_WORLD {
                    let p = chapter_pos(w, c, mode);
                    assert!(p >= prev - 1e-12, "world {w} mode {mode} chapter {c}: {p} < {prev}");
                    prev = p;
                }
            }
        }
    }

    #[test]
    fn kepler_solver_converges() {
        for &ecc in &[0.0, 0.0167, 0.2056, 0.6] {
            for i in 0..8 {
                let m = (i as f64) * 0.75;
                let ea = solve_kepler(m, ecc);
                let resid = (ea - ecc * ea.sin() - m.rem_euclid(TAU)).abs();
                assert!(resid < 1e-10, "ecc={ecc} m={m} resid={resid}");
            }
        }
    }

    #[test]
    fn particle_sim_stays_in_unit_bounds() {
        let count = init_particles_inner(128, 42);
        assert_eq!(count, 128);
        step_particles_inner(0.016, 1.5, 0.4, -0.2);
        unsafe {
            for i in 0..count {
                let x = PARTICLE_OUT[i * PARTICLE_STRIDE];
                let y = PARTICLE_OUT[i * PARTICLE_STRIDE + 1];
                assert!((0.0..=1.0).contains(&x), "x={x}");
                assert!((0.0..=1.0).contains(&y), "y={y}");
            }
        }
    }
}
