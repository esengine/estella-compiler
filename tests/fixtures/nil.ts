// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * undefined and null in module functions: every function here compiles, and
 * answers as TypeScript does, through the interpreter and as C: a number or a
 * boolean that may be nothing told from NaN and false, each nothing itself
 * only, `??` and `?.` evaluating what they stand on once.
 */

export interface Spot { x: number; tag?: string; next: number | null }
export interface Node2 { v: number; spot: Spot | null }

export function orNumber(x: number | undefined, y: number): number { return x ?? y; }
export function orNull(x: number | null | undefined, y: number): number { return x ?? y; }
export function same(a: number | undefined, b: number | null | undefined): boolean { return a === b; }
export function kind(x: number | null | undefined): string {
    if (x === undefined) return 'undefined';
    if (x === null) return 'null';
    if (x !== x) return 'NaN';
    return `n${x}`;
}
export function flag(b: boolean | undefined): number { return b === undefined ? 2 : b ? 1 : 0; }
export function either(b: boolean | null, c: boolean | null): boolean | null { return b ?? c; }
export function pass(x: number | null): number | null { return x; }
export function maybe(n: number): number | undefined { if (n > 0) return n * 2; }
export function chained(n: number): number { return (maybe(n) ?? maybe(-n) ?? -1) + 1; }
export function optional(a: number, b?: number, c = 10): number { return a + (b ?? 100) + c; }
export function calls(a: number): number { return optional(a) + optional(a, 1) + optional(a, undefined, 2) * 1000; }
export function pastEnd(xs: number[], i: number): number { return xs[i] ?? -7; }
export function lastOr(xs: number[]): number { return xs.pop() ?? -9; }
export function typedPast(xs: Float64Array, i: number): number { return xs[i] ?? 0.5; }
export function kept(xs: number[], i: number): string {
    const x: number | undefined = xs[i];
    return x === undefined ? 'none' : String(x);
}
export function word(s: string | null | undefined): string { return `${s}|${s ?? 'none'}|${s?.length ?? -1}`; }
export function truthy(s: string | undefined, n: number | null, o: Spot | null): number { return (s ? 1 : 0) + (n ? 2 : 0) + (o ? 4 : 0) + (!s && !n ? 8 : 0); }
export function length(s?: string): number { return s?.length ?? 0; }
export function deep(n: Node2 | null): number { return n?.spot?.next ?? (n?.v ?? -1) * 2; }
export function tagOf(n: Node2 | undefined): string { return n?.spot?.tag ?? 'no tag'; }
export function throws(n: Node2 | null): number { return n!.spot!.x; }
export function fields(x: number, t?: string): Spot { return t === undefined ? { x, next: null } : { x, tag: t, next: x }; }
export function read(x: number, t: string | undefined): string { const s = fields(x, t); return `${s.x},${s.tag},${s.next}`; }
export function setField(s: Spot, x: number | null): number { s.next = x; if (s.next !== null) s.next += 1; return s.next ?? -1; }
export function best(xs: number[]): number {
    let top: number | null = null;
    for (const x of xs) if (top === null || x > top) top = x;
    return top ?? -1;
}
export function furthest(ps: Spot[]): number {
    let far: Spot | null = null;
    for (const p of ps) if (p && (!far || p.x > far.x)) far = p;
    return far?.x ?? -1;
}
export function late(n: number): string {
    let s: string | undefined;
    if (n > 1) s = 'big';
    return s ?? 'small';
}
export function counted(xs: number[]): number {
    const m = new Map<number, number>();
    for (const x of xs) { const k = Math.floor(x) & 3; m.set(k, (m.get(k) ?? 0) + 1); }
    return (m.get(0) ?? 0) * 100 + (m.get(1) ?? 0) * 10 + (m.get(9) ?? 5);
}
function ask(n: number): number | null { return n > 3 ? n : null; }
export function once(n: number): number { return (ask(n) ?? 1) * (ask(n + 1) ?? 2); }
export function orWord(a: string, b: string): string { return a || b; }
export function andSpot(p: Spot | null, n: number): Spot | null { return p && n > 0 ? p : null; }
export function loose(x: number | null | undefined): boolean { return x == null; }
export function ternary(n: number): number | null { return n > 0 ? n : null; }
export function useTernary(n: number): number { const t = ternary(n); return t === null ? -1 : t + 1; }
/** Asserted to be something where it may not be: arithmetic makes of nothing what JS's does, undefined NaN and null 0. */
export function asserted(x: number | null | undefined): number { return x! * 2 + 1; }
export function comparedNull(x: number | null): boolean { return x! >= 0; }
/** Narrowed by a test of the field, and read again. */
export function twice(s: Spot): number { return s.next !== null ? s.next + s.x : s.x; }
export function boolField(on: boolean | undefined, n: number): number { let k = 0; for (let i = 0; i < 4; i++) { if (on) k += i; else k -= n; } return k; }
export function joined(xs: number[]): string { let s = ''; for (const x of xs) s += `${x},`; return s; }
export function firstEmpty(xs: number[]): number { for (let i = 0; i < 9; i++) if (xs[i] === undefined) return i; return -1; }
export function holds(xs: number[] | undefined): number { return xs?.length ?? -1; }
export function sumMaybe(xs: number[] | null): number { if (!xs) return -1; let s = 0; for (const x of xs) s += x; return s; }
export function early(p: Spot | undefined): number { if (p === undefined) return 0; const q = p; return q.x + (q.next || 5); }
export function passed(x?: number | null): string { return kind(x); }
/** Whole numbers and null in one local: an integer could not hold the null. */
export function wholeOrNull(n: number, xs: Int32Array): number { let v = (null) as number | null | undefined; if (n > 2) v = xs.length; return (v ? 1 : 0) + (v === null ? 10 : 0) + (v ?? 100); }
/** Known to be null where it is asked of. */
export function knownNull(n: number): number { const s = null as Spot | null | undefined; return (s?.x ?? n) + 1; }
/** Asserted to be an object: reading a field of null throws JS's TypeError, which names it. */
export function banged(p: Spot | null | undefined): number { return p!.x; }
export function bangedSet(p: Spot | null, v: number): number { p!.x = v; return v; }
/** An element TypeScript takes to be there, and another kind of value where it is not. */
export function lacking(xs: number[], i: number): string { return `${xs[i | 0] ?? 'none'}${(xs[99] ?? 'far')}`; }
export function emptied(xs: string[] | null, ys?: number[]): string { const all = xs ?? []; return `${(xs ?? []).length}${all.join()}${new Set(xs ?? []).size}${(ys ?? []).length}`; }
