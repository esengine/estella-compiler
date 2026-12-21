// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/** Generic functions and classes: every exported function compiles, and answers as TypeScript does. */

interface Pt { x: number; y: number }
function map<T, U>(xs: readonly T[], f: (x: T, i: number) => U): U[] { const out: U[] = []; for (let i = 0; i < xs.length; i++) out.push(f(xs[i]!, i)); return out; }
function last<T>(xs: readonly T[]): T | undefined { return xs.length > 0 ? xs[xs.length - 1] : undefined; }
function or<T>(x: T | null | undefined, d: T): T { return x ?? d; }
function pair<A, B>(a: A, b: B): { first: A; second: B } { return { first: a, second: b }; }
function group<T, K extends string | number>(xs: readonly T[], by: (x: T) => K): Map<K, T[]> { const out = new Map<K, T[]>(); for (const x of xs) { const k = by(x); const l = out.get(k); if (l) l.push(x); else out.set(k, [x]); } return out; }
function largest<T extends { x: number }>(xs: readonly T[]): T | null { let best: T | null = null; for (const p of xs) if (!best || p.x > best.x) best = p; return best; }
const twice = <T>(x: T): [T, T] => [x, x];
function chain<T>(x: T): T { return x; }
function flat<T>(xs: readonly T[][]): T[] { const out: T[] = []; for (const r of xs) out.push(...r); return out; }
function count<T>(xs: readonly T[], is: (x: T) => boolean, at = 0): number { return at >= xs.length ? 0 : (is(xs[at]!) ? 1 : 0) + count(xs, is, at + 1); }
function swap<A, B>(p: { first: A; second: B }): { first: B; second: A } { return pair(p.second, p.first); }

export function mapped(n: number): string { const a = map([n, 2, 3], (x) => x * 2), b = map(['a', 'bc'], (s, i) => s.length + i), c = map([n], (x) => `v${x}`); return `${a.join()}|${b.join()}|${c.join()}`; }
export function lasts(n: number, s: string): string { const ps: Pt[] = [{ x: n, y: 1 }]; const p = last(ps); if (p) p.x += 1; return `${last([1, n]) ?? 'no'}${last([s]) ?? 'no'}${ps[0]!.x}${last<number>([]) === undefined}`; }
export function ors(n: number, s: string | null): string { return `${or(s, 'none')}${or(n > 1 ? n : null, -1)}${or<boolean>(undefined, true)}`; }
export function pairs(n: number, s: string): string { const p = pair(n, s), q = swap(p), r = pair({ x: n, y: 2 }, [n, 1]); r.second.push(3); return `${p.first}${q.first}${q.second}${r.first.y}${r.second.length}${twice(s)[1]}${twice(n)[0]}`; }
export function grouped(xs: string[], ns: number[]): string { const words = group(xs.filter((x) => x !== undefined), (s) => s.slice(0, 1)); const parity = group(ns.filter((n) => n === n), (n) => (n > 0 ? 1 : 0)); let out = ''; for (const [k, v] of words) out += k + v.length; return `${out}${parity.get(1)?.length ?? 0}${parity.size}`; }
export function best(n: number): string { const a = largest([{ x: 1, y: 2 }, { x: n, y: 3 }]); const b = largest([{ x: n, name: 'q' }, { x: 5, name: 'r' }]); return `${a ? a.y : '-'}${b?.name ?? '-'}`; }
export function flattened(n: number): number { return flat([[n], [1, 2]]).length + flat([['a'], []]).length * 10; }
export function counted(ns: number[], n: number): number { return count([1, n, 3], (x) => x > 2) * 10 + count(['a', ''], (s) => s === '') + (ns.length >= 0 ? 0 : 1); }
export function chained(n: number): number { return chain(chain(n)) + chain('ab').length; }

class Stack<T> {
    private items: T[] = [];
    pushes = 0;
    constructor(first?: T) { if (first !== undefined) this.items.push(first); }
    push(x: T): this { this.items.push(x); this.pushes++; return this; }
    pop(): T | undefined { return this.items.pop(); }
    get size(): number { return this.items.length; }
    get top(): T | null { return this.items.length > 0 ? this.items[this.items.length - 1]! : null; }
    set top(x: T | null) { if (x !== null) this.items[Math.max(0, this.items.length - 1)] = x; }
    map<U>(f: (x: T) => U): Stack<U> { const out = new Stack<U>(); for (const x of this.items) out.push(f(x)); return out; }
    static of<V>(x: V): Stack<V> { return new Stack<V>(x); }
}
export function stacks(n: number, s: string): string { const a = new Stack<number>(n), b = new Stack<string>(); a.push(2).push(3); b.push(s); const c = a.map((x) => `n${x}`); c.top = 'last'; const d = Stack.of({ x: n, y: 4 }); return `${a.size}${a.pop() ?? '-'}${b.pop() ?? '-'}${b.pop() ?? 'none'}${c.top ?? ''}${c.size}${d.top!.y}${a.pushes}`; }
interface Tree<T> { value: T; kids: Tree<T>[] }
function walk<T>(t: Tree<T>, f: (v: T) => void): void { f(t.value); for (const k of t.kids) walk(k, f); }
export function trees(n: number): string { const t: Tree<number> = { value: n, kids: [{ value: 2, kids: [] }, { value: 3, kids: [{ value: 4, kids: [] }] }] }; let s = 0; walk(t, (v) => { s += v; }); let out = ''; walk({ value: 'a', kids: [{ value: 'b', kids: [] }] }, (v) => { out += v; }); return `${s}${out}`; }
class Cache<K, V> { private readonly held = new Map<K, V>(); hits = 0; get(k: K, make: (k: K) => V): V { const v = this.held.get(k); if (v !== undefined) { this.hits++; return v; } const made = make(k); this.held.set(k, made); return made; } }
const lengths = new Cache<string, number>();
export function cached(s: string): number { const c = new Cache<number, string>(); c.get(1, (k) => `k${k}`); c.get(1, () => 'other'); return lengths.get(s, (k) => k.length) * 10 + c.hits; }
type Result<T> = { ok: true; value: T } | { ok: false; error: string };
function ok<T>(value: T): Result<T> { return { ok: true, value }; }
function fail<T>(error: string): Result<T> { return { ok: false, error }; }
function unwrap<T>(r: Result<T>, d: T): T { return r.ok ? r.value : d; }
export function results(n: number, s: string): string { const a: Result<number> = n > 0 ? ok(n) : fail('neg'); const b: Result<string> = s.length > 1 ? ok(s) : fail('short'); return `${unwrap(a, -1)}${unwrap(b, '?')}${b.ok ? '' : b.error}`; }
/** Of no type parameter, and of itself: one type inside a generic function and out. */
interface Step { name: string; next: Step | null; at: Pt }
function follow<T extends { next: T | null }>(from: T, n: number): T { let s = from; while (n-- > 0 && s.next) s = s.next; return s; }
function firstStep<T>(x: T, steps: Step[]): Step { const s = steps[0]!; const l: Step[] = [s, ...steps]; return x === null ? l[1]! : s; }
export function steps(n: number): string { const b: Step = { name: 'b', next: null, at: { x: n, y: 2 } }, a: Step = { name: 'a', next: b, at: { x: 1, y: 1 } }; return `${follow(a, 1).name}${firstStep(n, [b]).at.y}${firstStep('s', [a]).next?.name ?? '-'}`; }
/** Its own types the other way round each time. */
function turns<A, B>(a: A, b: B, n: number, show: (a: A) => string, other: (b: B) => string): string { return n <= 0 ? show(a) : show(a) + turns(b, a, n - 1, other, show); }
function wrap<T>(x: T): number { return size([x]); }
function size<T>(xs: T[]): number { return xs.length; }
export function turned(n: number, s: string): string { return turns(n, s, 3, (x) => `${x}`, (x) => `'${x}`) + wrap([n]) + wrap(s); }
