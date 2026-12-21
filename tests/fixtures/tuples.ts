// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/** Tuples and patterns: every exported function compiles, and answers as TypeScript does. */

export type Vec3 = [number, number, number];
type RO = readonly [number, number, number];
export type Named = [name: string, at: number, on: boolean];
interface Box { min: Vec3; max: Vec3; tag: string }

export function add(a: RO, b: RO): Vec3 { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
export function dot(a: RO, b: RO): number { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
export function cross([ax, ay, az]: RO, [bx, by, bz]: RO): Vec3 { return [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx]; }
export function len(a: RO): number { return a.length + Math.sqrt(dot(a, a)); }
export function make(n: number): Named { return [`n${n}`, n, n > 2]; }
export function spell(t: Named): string { const [name, at, on] = t; return `${name}@${at}${on ? '!' : ''}`; }
export function scale(a: Vec3, k: number): Vec3 { a[0] *= k; a[1] = a[1] * k; a[2]++; return a; }
export function same(a: Vec3, b: Vec3): boolean { return a === b; }
export function pick(a: Vec3, i: number): number { return a[i]! + 1; }
export function pickOr(a: Vec3, i: number): number { return a[i] ?? -7; }
export function sum(a: Vec3): number { let s = 0; for (let i = 0; i < 3; i++) s += a[i]!; for (let i = 0; i < a.length; i++) s += a[i]! * i; return s; }
export function box(n: number): Box { const b: Box = { min: [0, 0, 0], max: [n, n, n], tag: 'b' }; b.min[1] = -n; b.max = [b.min[1], 1, 2]; return b; }
export function size({ min, max, tag }: Box): string { const [x0, , z0] = min; const [x1, y1] = max; return `${tag}:${x1 - x0},${y1},${z0}`; }
export function pairs(n: number): number { const ps: [number, string][] = []; for (let i = 0; i < 4; i++) ps.push([i * n, 'p' + i]); let s = 0; for (const [v, t] of ps) s += v + t.length; const last = ps[3]!; return s + last[0]; }
export function edges(ps: [number, number][]): number { let s = 0; for (const [a, b] of ps) s += a * 10 + b; return s; }
export function swap(a: number, b: number): number { let x = a, y = b; [x, y] = [y, x]; [x, y] = [x + y, x - y]; return x * 100 + y; }
export function swapIn(xs: number[], i: number): number { [xs[0], xs[1]] = [xs[1]! + 0, xs[0]! + 0]; return xs[i] === undefined ? -1 : xs.length; }
export function fields(n: number): string { const p = { x: n, y: 2, s: 'q' }; const { x, y: why, s } = p; let a = 0; ({ x: a } = p); return `${x}${why}${s}${a}`; }
export function defaults({ a = 5, b }: { a?: number; b?: string } = {}): string { return `${a}:${b ?? 'none'}`; }
export function firstTwo(xs: number[]): number { const [a = 1, b = 2] = xs; return a * 10 + b; }
export function maybe(t: Vec3 | null): number { if (!t) return 0; const [x] = t; return x + t[1]; }
export function missing(ts: Vec3[], i: number): number { const [x, y] = ts[i]!; return x + y; }
const AXES = [[1, 0, 0], [0, 1, 0], [0, 0, 1]] as const;
const START: Vec3 = [1, 2, 3];
export function axis(i: number): number { const a = AXES[1]; return a[1] * i + AXES[2][2]; }
export function drift(d: number): Vec3 { START[0] += d; const s: Vec3 = [...START]; s[1] = 0; return add(s, [...s]); }
export function spread(a: [number, number], z: number): Vec3 { return [...a, z]; }
export function nested(n: number): number { const t: [Vec3, [string, Vec3]] = [[n, 1, 2], ['k', [3, n, 5]]]; const [[a], [k, [, b]]] = t; return a + b + k.length + t[1][1][2]; }
export function bools(t: [boolean, boolean | undefined]): number { return (t[0] ? 1 : 0) + (t[1] === undefined ? 10 : t[1] ? 100 : 0); }
const byKey = new Map<string, [number, number]>();
export function keyed(k: string, n: number): number { const was = byKey.get(k); byKey.set(k, [n, was ? was[0] : -1]); const [a, b] = byKey.get(k)!; return a * 2 + b; }
