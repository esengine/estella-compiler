// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/** Typed arrays made, kept and returned: every exported function compiles, and answers as TypeScript does. */

interface Grid { w: number; data: Float32Array }
interface Mesh { vertices: Uint8Array; index: Uint16Array | null; name: string }

export function ramp(n: number): Float32Array { const m = n > 0 && n < 50 ? n : 4; const a = new Float32Array(m); for (let i = 0; i < a.length; i++) a[i] = i * 0.1; return a; }
export function sized(n: number): number { return new Int16Array(n % 64).length; }
export function grid(w: number): Grid { const n = Math.abs(w | 0) % 5; const g: Grid = { w: n, data: new Float32Array(n * n) }; for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) g.data[y * n + x] = x - y; return g; }
export function sum(g: Grid): number { let s = 0; for (let i = 0; i < g.data.length; i++) s += g.data[i]!; for (const v of g.data) s += v; return s; }
export function bump(g: Grid, k: number): number { g.data[0]! += k; g.data[1]!++; const was = g.data[5]; g.data[2] = 7; return (was ?? -1) + (g.data[99] ?? 100); }
export function same(a: Uint8Array, b: Uint8Array): boolean { return a === b; }
export function pass(a: Uint8ClampedArray): Uint8ClampedArray { a[0] = 300; a[1] = -5; a[2] = 2.5; return a; }
export function copyOf(a: Float64Array): Float64Array { return new Float64Array(a); }
export function narrow(a: Float64Array): Int8Array { const b = new Int8Array(a); return b; }
export function clamp(a: Float32Array): Uint8ClampedArray { return Uint8ClampedArray.from(a); }
export function fromList(xs: number[]): Int32Array { return new Int32Array(xs); }
export function literal(x: number): Uint16Array { return new Uint16Array([x, 2, 70000]); }
export function part(a: Int32Array, i: number, j: number): number { const s = a.subarray(i, j); s[0] = 9; s.fill(4, 1, 2); let t = s.length; for (const v of a) t = t * 3 + v; return t; }
export function cut(a: Uint32Array, i: number): Uint32Array { return i > 2 ? a.slice(i) : a.slice(0, -1); }
export function put(a: Float32Array, b: Float64Array, at: number): Float32Array { a.set(b, at); return a; }
export function shift(a: Int16Array, at: number): Int16Array { a.set(a.subarray(0, 3), Math.abs(at | 0) % 3); return a; }
export function putList(a: Uint8Array, xs: number[]): number { a.set(xs); return a[0]! + a.length; }
export function filled(n: number, v: number): Uint8Array { return new Uint8Array(Math.abs(n | 0) % 9).fill(v).fill(1, -2); }
export function mesh(n: number): Mesh { const m = Math.abs(n | 0) % 6; return { vertices: new Uint8Array(m).fill(n), index: m > 2 ? new Uint16Array([m, n]) : null, name: `m${m}` }; }
export function indexed(m: Mesh): number { return (m.index ? m.index[1] ?? -2 : -1) + m.vertices.length + m.name.length; }
function total(a: Float32Array): number { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]!; return s; }
export function inner(g: Grid): number { return total(g.data) + total(new Float32Array(3).fill(2)) + total(g.data.subarray(1)); }
/** Handed over whole, the field let go of by the callee while it reads. */
let kept = new Float32Array(3);
let sink: Float32Array | null = null;
function dropAll(a: Float32Array): number { kept = new Float32Array(1); sink = null; let s = 0; for (let i = 0; i < a.length; i++) s += a[i]!; return s; }
export function lent(v: number): number { kept = new Float32Array(3).fill(v); return dropAll(kept) + kept.length; }
export function viewed(v: number): number { const a = kept; a[0] = v; kept = new Float32Array(2); let s = 0; for (let i = 0; i < a.length; i++) s += a[i]!; return s + kept[0]!; }
export function store(a: Float32Array): number { const was = sink; sink = a; return was ? was.length : -1; }
export function stored(i: number): number { return sink ? sink[i] ?? -1 : -2; }
class Ring { private readonly at: Float64Array; private n = 0; constructor(size: number) { this.at = new Float64Array(size); } push(v: number): number { this.at[this.n++ % this.at.length] = v; return this.at[0]!; } get all(): Float64Array { return this.at; } }
const ring = new Ring(4);
export function pushed(v: number): number { ring.push(v); const all = ring.all; let s = 0; for (const x of all) s += x; return s; }
export function loops(n: number): number { let s = 0; for (let k = 1; k < 4; k++) { const a = new Int32Array(k * 2); for (let i = 0; i < a.length; i++) a[i] = i * k + n; for (let i = 0; i < a.length; i++) s += a[i]!; } return s; }
export function lookup(a: Uint8Array | undefined, i: number): number { const t = a ?? new Uint8Array(4); return t[i] ?? -1; }
export function kinds(v: number): number { const a = new Int8Array(1), b = new Uint32Array(1), c = new Float64Array(1), d = new Uint16Array(1); a[0] = v; b[0] = v; c[0] = v; d[0] = v; return a[0]! + b[0]! * 2 + c[0]! * 3 + d[0]!; }
/** Checked, then read and written again; and one that is not there. */
let maybe: Float32Array | null = null;
let list: number[] | null = null;
export function setUp(n: number): void { maybe = n > 1 ? new Float32Array(4) : null; list = n > 2 ? [1, 2] : null; }
export function writeMaybe(i: number, v: number): number { if (maybe) maybe[i] = v; return maybe ? maybe[i] ?? -1 : -2; }
export function writeAnyway(i: number, v: number): number { maybe![i] = v; list![0] = v * 1; return list![0]! + maybe!.length; }
export function writeOrder(): number { let k = 0; const f = (list ?? [0]).length; maybe![k++] = f; return k; }
export function found(xs: number[], i: number): number { const x = xs[i]; if (x === undefined) return -1; return x; }
export function selfSame(a: Float64Array, i: number): number { const v = a[i]; const w = a[i + 1]; return (v === v ? 1 : 0) + (v === w ? 10 : 0); }
/** An array read of a field on every pass: taken once where nothing points it elsewhere, and not where something does. */
export function eachPass(g: Grid, k: number): number { for (let r = 0; r < 3; r++) for (let i = 0; i < g.data.length; i++) g.data[i]! += i * k; return g.data[2] ?? -1; }
export function repointed(g: Grid): number { let s = 0; for (let i = 0; i < 6; i++) { s += g.data[i] ?? 100; if (i === 2) g.data = new Float32Array([7, 8, 9, 10, 11]); } return s; }
function renew(g: Grid, i: number): number { if (i === 1) g.data = new Float32Array(4).fill(3); return i; }
export function renewed(g: Grid): number { let s = 0; for (let i = 0; i < 5; i++) s += renew(g, i) + (g.data[i] ?? 50); return s; }
export function noObject(gs: Grid[], n: number): number { const g = gs[0]!; let s = 0; for (let i = 0; i < n && i < 7; i++) s += g.data[i & 3] ?? 1; return s; }
export function variablePass(v: number): number { let s = 0; for (let i = 0; i < 4; i++) { kept[i] = v + i; s += kept[i] ?? 0.5; } return s + kept.length; }
