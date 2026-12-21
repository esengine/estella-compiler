// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * Module variables and classes: every exported function compiles, and answers
 * as TypeScript does through a sequence of calls, each seeing what the ones
 * before it left.
 */

interface Hit { at: number; tag: string }

let count = 0;
let last: number | null = null;
let label = 'none';
let on = false;
const seen = new Set<number>();
const byName = new Map<string, number>();
let recent: number[] = [];
let best: Hit | null = null;
const table = [3, 1, 4, 1, 5, 9];
const first = table[0]! * 2 + 1;
let cache: Map<number, number> | null = null;
let unset: string | undefined;

function next(): number { return ++count; }
const started = next() + next();

export function tick(n: number): number { count += n; last = n; return count; }
export function lastOr(d: number): number { return last ?? d; }
export function forget(): void { last = null; unset = undefined; }
export function relabel(s: string): string { const was = label; label = s + label.length; return was; }
export function flip(): boolean { on = !on; return on; }
export function firstTime(n: number): boolean { if (seen.has(n)) return false; seen.add(n); return true; }
export function add(name: string, n: number): number { byName.set(name, (byName.get(name) ?? 0) + n); return byName.size; }
export function remember(n: number): number { recent.push(n); if (recent.length > 4) recent = recent.slice(1); return recent[0]!; }
export function sumRecent(): number { let s = 0; for (const x of recent) s += x; return s; }
export function better(at: number, tag: string): string { if (!best || at > best.at) best = { at, tag }; return best.tag; }
export function drop(): void { best = null; recent = []; }
export function lookup(i: number): number { return table[i] ?? first; }
export function fixed(): number { return started * 10 + first; }
export function squared(n: number): number {
    if (!cache) cache = new Map();
    const known = cache.get(n);
    if (known !== undefined) return known + 0.5;
    cache.set(n, n * n);
    return n * n;
}
export function uncache(n: number): void { if (n > 3) cache = null; }
export function sized(): number { return cache!.size; }
export function note(s: string): string { const was = unset; unset = s; return was === undefined ? 'undefined' : was; }

/** A field changed by a callee between two reads of it, and an array let go of while it is being read. */
function clear(): number { recent = [100]; return recent.length; }
export function replaced(n: number): number { recent = [n, n + 1]; return recent[0]! + clear() * recent[0]!; }
function grow(xs: number[]): number { recent = []; xs.push(7); return xs.length; }
export function handed(n: number): number { recent = [n]; return grow(recent) + recent.length; }

class Counter {
    private n = 0;
    readonly step: number;
    name: string;
    private log: number[] = [];
    parent: Vec | null = null;
    note?: string;
    #hidden = 5;
    constructor(step: number, name = 'counter', public scale = 2) {
        const s = step < 1 ? 1 : step;
        this.step = s;
        this.name = name + s;
        this.bump();
    }
    bump(): this { this.n += this.step * this.scale; this.log.push(this.n); this.#hidden++; return this; }
    get value(): number { return this.n; }
    set value(v: number) { this.n = v; this.log.push(-v); }
    get hidden(): number { return this.#hidden; }
    total(): number { let s = 0; for (const x of this.log) s += x; return s + this.twice(1); }
    private twice(x: number): number { return x * 2 + this.n; }
    attach(v: Vec): void { this.parent = v; }
    static from(v: Vec): Counter { const c = new Counter(v.x); c.attach(v); return c; }
}

class Vec {
    constructor(public x: number, public y = 0) {}
    plus(o: Vec): Vec { return new Vec(this.x + o.x, this.y + o.y); }
    scale(k: number): Vec { this.x *= k; this.y *= k; return this; }
    get length2(): number { return this.x * this.x + this.y * this.y; }
    eq(o: Vec): boolean { return this === o || (this.x === o.x && this.y === o.y); }
}
class Empty { ping(): number { return 1; } }

let shared: Counter | null = null;
const origin = new Vec(1, 2);
const pool: Vec[] = [];

export function counted(step: number, times: number): string {
    const c = new Counter(step);
    for (let i = 0; i < times && i < 6; i++) c.bump().bump();
    c.value = c.value + 1;
    return `${c.name}:${c.value}:${c.total()}:${c.hidden}:${c.step}`;
}
export function named(name: string, scale: number): string { const c = new Counter(2, name, scale); return c.name + c.value + (c.note ?? '-'); }
export function keep(n: number): number { if (!shared) shared = new Counter(n); return shared.bump().value; }
export function letGo(n: number): number { const was = shared; shared = null; return was ? was.value + n : n; }
export function moved(x: number, y: number): number { origin.x += x; const v = origin.plus(new Vec(x, y)).scale(2); return v.length2 + origin.y; }
export function pooled(x: number): number { pool.push(new Vec(x)); if (pool.length > 5) pool.length = 0; let s = 0; for (const v of pool) s += v.plus(origin).x; return s; }
export function pick(i: number): number { return pool[i]!.scale(1).x; }
export function parented(x: number): number { const c = Counter.from(new Vec(x, 3)); const p = c.parent; return (p?.length2 ?? -1) + (c.parent?.plus(origin).y ?? 0); }
export function same(x: number, y: number): boolean { const a = new Vec(x, y); return a.eq(a) && !a.eq(new Vec(x, y + 1)) && a.eq(new Vec(x, y)); }
export function empty(): number { return new Empty().ping(); }
export function missing(n: number): number { const c: Counter | null = n > 2 ? new Counter(n) : null; return c!.bump().value + c!.total(); }
/** The receiver is taken, and found missing, before the arguments are. */
export function order(n: number): number { const v = pool[n]; v!.plus(new Vec(next())); return count; }
export function counts(): number { return count; }
/** The object a field holds, replaced by the method called on it. */
class Holder { v: Vec = new Vec(1); swap(n: number): number { return this.v.scale(this.renew(n)).x + this.v.x; } renew(n: number): number { this.v = new Vec(n); return 3; } }
export function swapped(n: number): number { return new Holder().swap(n); }

/** Assignments read as values. */
export function chained(n: number): number { let a = 0; let b = 1; a = b = n; const xs = [1, 2, 3]; let i = 0; xs[i++] = i; const c = xs[i++]! + i; return a * 100 + b * 10 + c + xs[0]! + i; }
export function postfix(n: number): number { const c = new Counter(2); const was = c.step > 0; return n++ * 10 + n + (was ? 1 : 0); }
export function fieldValue(n: number): number { const v = new Vec(n); const a = v.x++; const b = ++v.x; const d = (v.y += 5); return a + b * 2 + d * 3 + v.x; }
export function whileNext(n: number): number { let s = 0; let k = 0; while (k++ < 5) s += k; let m = n > 9 ? 9 : n; do { s++; } while (--m > 0 && s < 40); return s; }
export function stringy(s: string): string { let t = ''; let k = 0; const u = (t += s) + (t = 'x') + t + k++ + k; label = t; return u; }
export function branchy(n: number): number { let k = 1; const r = n > 2 ? (k = 5) : k++; return r * 10 + k + (n > 4 && (k += 2) > 3 ? k : 0); }
export function nextId(): string { return `id${count++}-${++count}`; }
type Msaa = 1 | 2 | 4;
interface Quality { msaa: Msaa; tag: 'low' | 'high' }
export function quality(n: number): number { const q: Quality = { msaa: n > 2 ? 4 : 1, tag: 'low' }; const m: Msaa = q.msaa; const xs: Msaa[] = [m, 2]; return m * 10 + xs[1]!; }
function has(s: ReadonlySet<number>, m: ReadonlyMap<string, number>, n: number): number { return (s.has(n) ? 1 : 0) + (m.get('a') ?? 0) + s.size; }
export function readOnly(n: number): number { return has(seen, byName, n); }
/** Named as another file's would be; found by what it is, not by its name. */
class Walk { items: number[] = []; *[Symbol.iterator](): Iterator<number> { yield 1; } put(n: number): number { return this.items.push(n); } }
export function walk(n: number): number { const w = new Walk(); w.put(n); return w.put(n + 1); }
