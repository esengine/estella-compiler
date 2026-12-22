// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/** Small functions written where they are called, and indices worked out as integers: each answers as TypeScript does. */

function step(h: number, w: number): number { return Math.imul(h ^ w, 0x01000193) >>> 0; }
function mix(x: number, y: number, seed: number): number { let h = Math.imul(x, 374761393) + Math.imul(y, 668265263) + seed; h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967295; }
function clampTo(v: number, lo: number, hi: number): number { if (v < lo) return lo; if (v > hi) return hi; return v; }
function kind(v: number): number { let k = 0; if (v > 10) { k = 1; } else if (v < -10) { if (v < -1000) return -9; k = 2; } v = v + k; return v * 2; }
function sign(v: number): boolean { return v > 0 || 1 / v < 0; }
function near(xs: Float32Array, i: number): number { return xs[i]! + xs[i + 1]!; }
interface Slope { x: number }
function curve(x: number, scale: number, out?: Slope): number { const f = x - Math.floor(x); if (out) { out.x = f; } return f * f * scale; }
function deep(n: number): number { return n <= 0 ? 0 : 1 + deep(n - 1); }

export function hashed(n: number, k: number): number { let h = k >>> 0; for (let i = 0; i < 50; i++) h = step(h, i + n); return h; }
export function mixed(x: number, y: number): number { return mix(x, y, 7) + mix(x + 1, y, 7) * mix(Math.floor(x), y, 1e10); }
export function clamped(a: number, b: number): number { return clampTo(a, -5, b) + (a > 3 ? clampTo(b, a, 9) : clampTo(a / b, 0, 1)); }
export function kinds(a: number, b: number): string { return `${kind(a)}|${kind(b)}|${a > 0 && sign(b)}|${sign(a) ? kind(1) : kind(b)}`; }
export function reads(xs: Float32Array, i: number): number { let s = 0; for (let k = -1; k < xs.length; k++) s += near(xs, k) > 2 ? 1 : 0; return s + near(xs, i); }
export function writesFirst(xs: Float32Array, i: number): number { const at = (k: number): number => { xs[k] = 9; return k; }; return at(i | 0) + near(xs, i | 0); }
export function curved(x: number): number { const o: Slope = { x: 0 }; return curve(x, 2) + curve(x + 0.5, 3, o) + o.x; }
export function texts(s: string, n: number): number { let h = n | 0; for (let i = 0; i < s.length; i++) h = step(h, s.charCodeAt(i)); return h; }
export function tested(n: number): number { let k = n > -50 && n < 50 ? n : 3, t = 0; while (clampTo(k, 0, 6) < 5 && t < 9) { k += 1; t++; } return k * 10 + t; }
export function deeper(n: number): number { return deep(n > 0 && n < 20 ? n | 0 : 4) + clampTo(deep(3), 1, 2); }

/** Pictures, of whatever sizes come: none, less than none, a part of a pixel, or more than there is. */
export function flipped(src: Uint8Array, w: number, h: number): number { let t = 0; for (let y = 0; y < h && y < 40; y++) { const from = (h - 1 - y) * w; for (let x = 0; x < w && x < 40; x++) { const i = (from + x) * 4; t += (src[i] ?? 1) * 3 + (src[i + 3] ?? 2); } } return t; }
export function boxed(src: Uint8Array, w: number, f: number): number { let t = 0; for (let y = 0; y < 3; y++) { const a = y * f; for (let s = 0; s < f && s < 5; s++) { const row = (a + s) * w + y * f; for (let x = 0; x < f && x < 5; x++) t += src[row + x] ?? 0.5; } } return t; }
export function strided(xs: Float32Array, n: number, k: number): number { let t = 0; for (let i = 0; i < n * k && i < 60; i++) { t += xs[i * k] ?? -1; xs[i * k + 1] = i; } return t; }
export function starts(xs: Float32Array, a: number, b: number): string { let last = 0; for (let i = a; i < b && i < a + 30; i++) { last = i * b; if (xs[last]! > 0) break; } return `${last}${1 / last}`; }
export function wide(xs: Float32Array, w: number): number { const big = w * 1e9; let t = 0; for (let y = 0; y < 4; y++) { const k = y * big + 1; t += xs[k - y * big] ?? 7; } return t; }

/** Indices `a * i + c` and ones with what the loop does not change in them: whole or not, near the ends, or past them. */
export function rows(src: Uint8Array, w: number, h: number, from: number): number { let t = 0; const n = Math.min(h, 9), m = Math.min(w, 9); for (let y = 0; y < n; y++) { const at = (from + y) * w; for (let x = 0; x < m; x++) { const i = (at + x) * 3; t += (src[i] ?? -1) + (src[i + 2] ?? -3); } } return t; }
export function scaled(out: Float32Array, n: number, k: number): number { const m = Math.min(n, 30); for (let i = 0; i <= m; i++) { const o = i * 4 - k; out[o] = i; out[o + 3] = -i; } return out[1] ?? 9; }
export function below(out: Float32Array, n: number, a: number): number { const m = Math.min(n, 30); let t = 0; for (let i = Math.max(a, 0); i < m; i++) { out[i * 2 - 3] = i; t += out[2 * i - 5] ?? 0.25; } return t; }
export function mixedSteps(xs: Float32Array, n: number): number { const m = Math.min(n, 20); let t = 0; for (let i = 0; i < m; i++) { t += xs[i * 2] ?? 1; t += xs[i * 3] ?? 2; } return t; }
export function edge(xs: Uint8Array, n: number, base: number): number { const m = Math.min(n, 40); let t = 0; for (let i = 0; i < m; i++) { const o = 2 * i + base; xs[o] = i; t += xs[o + 1] ?? 0.5; } return t; }
export function rowsOf(n: number, w: number, base: number): number { const m = Math.min(n, 12), out = new Float32Array(m > 0 ? Math.floor(m) * 3 : 0); for (let i = 0; i < m; i++) { const o = i * 3; out[o] = w; out[o + 1] = i; out[o + 2] = base; } let t = 0; for (let i = 0; i < out.length; i++) t += out[i]! * (i + 1); return t; }
export function fits(k: number, base: number): number { const xs = new Uint8Array(64), b = Math.abs(base) < 40 ? Math.trunc(base) : 0, n = k > 0 && k < 9 ? Math.trunc(k) : 4; let t = 0; for (let y = 0; y < 4; y++) { const at = y * n + b; for (let x = 0; x < n; x++) { xs[(at + x) * 2 + 1] = x + 7; t += xs[(at + x) * 2 - 1] ?? 100; } } for (let i = 0; i < 64; i++) t = t * 3 % 100003 + xs[i]!; return t; }
export function cancelled(xs: Float32Array, n: number, k: number): number { const m = Math.min(n, 9); let t = 0; for (let i = 0; i < m; i++) t += (xs[i + k - k] ?? -1) + (xs[(i + k) * 2 - k] ?? -2); return t; }
