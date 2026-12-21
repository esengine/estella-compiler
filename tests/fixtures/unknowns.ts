// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/** Values of any type (unknown, object): every exported function compiles, and answers as TypeScript does. */

interface Pt { x: number; y: number }
interface Named { name: string; tags: string[] }
class Dot { constructor(public r: number) {} area(): number { return this.r * 3; } }
class Ring { constructor(public s: string) {} }

function word(v: unknown): string {
    if (v === undefined) return 'undef';
    if (v === null) return 'null';
    if (typeof v === 'number') return `n${v + 1}`;
    if (typeof v === 'string') return `s${v.length}${v}`;
    if (typeof v === 'boolean') return v ? 'yes' : 'no';
    if (typeof v === 'function') return 'fn';
    return Array.isArray(v) ? 'array' : 'object';
}
/** One of each kind of value. */
function some(n: number, s: string): unknown {
    switch (Math.abs(n | 0) % 12) {
        case 0: return n;
        case 1: return s;
        case 2: return n > 5;
        case 3: return null;
        case 4: return { x: n, y: 2 };
        case 5: return { name: s, tags: [s, 'b'] };
        case 6: return new Dot(n);
        case 7: return new Ring(s);
        case 8: return [n, 1, 2];
        case 9: return (k: number): number => k + n;
        case 10: return new Map<string, number>([[s, n]]);
        default: return undefined;
    }
}
export function words(v: unknown): string { return word(v); }
export function wordsOf(n: number, s: string): string { let out = ''; for (let i = 0; i < 12; i++) out += `${word(some(n + i, s))},`; return out; }
export function kinds(n: number, s: string): string { let out = ''; for (let i = 0; i < 12; i++) out += typeof some(n + i, s); return out; }
export function truths(v: unknown, n: number): string { return `${v ? 'T' : 'F'}${some(n, '') ? 'T' : 'F'}${!v}`; }
export function sames(a: unknown, b: unknown): boolean { return a === b; }
export function held(n: number): string { const p: Pt = { x: n, y: 1 }; const u: unknown = p, w: unknown = { x: n, y: 1 }; p.x = 7; return `${u === p}${u === w}${(u as Pt).x}`; }
export function taken(n: number, s: string): string {
    const v = some(n, s);
    if (typeof v === 'object' && v !== null) {
        if (v instanceof Dot) return `dot${v.area()}`;
        if (v instanceof Ring) return `ring${v.s}`;
        return 'thing';
    }
    return typeof v === 'number' ? `${v * 2}` : 'other';
}
export function casts(n: number, s: string): string {
    const kind = Math.abs(n | 0) % 12, v = some(n, s);
    if (kind === 0) return `${(v as number) + 1}`;
    if (kind === 1) return (v as string).slice(0, 2);
    if (kind === 2) return `${v as boolean}`;
    if (kind === 4) { const p = v as Pt; p.x += 1; return `${p.x},${(v as Pt).x}`; }
    if (kind === 5) return (v as Named).tags.join(s);
    if (kind === 8) { const xs = v as number[]; xs.push(9); return xs.join(); }
    if (kind === 9) return `${(v as (k: number) => number)(1)}`;
    if (kind === 10) return `${(v as Map<string, number>).get(s) ?? '-'}`;
    if (kind === 6 || kind === 7) return 'class';
    return `${(v as number | undefined) ?? 'none'}`;
}
/** Told wrong which it is, it throws where it is read. */
export function wrong(n: number, s: string): number { const v = some(n, s); return (v as Named).tags.length; }
export function wrongText(n: number, s: string): string { try { return (some(n > 5 ? 3 : n > 0 ? 5 : 11, s) as Named).name; } catch (e) { return e instanceof TypeError ? 'TypeError' : 'else'; } }

type Bag = Record<string, unknown>;
function bag(n: number, s: string): Bag { return { a: n, b: s, c: { x: n, y: 3 }, d: null, e: [n, 2], f: undefined }; }
export function bags(n: number, s: string): string {
    const b = bag(n, s);
    b['g'] = b['c'];
    delete b['a'];
    let out = '';
    for (const [k, v] of Object.entries(b)) out += `${k}:${word(v)};`;
    const c = b['c'];
    if (c !== null && typeof c === 'object') out += (c as Pt).y;
    const more: Bag = { ...b, h: 1 };
    return `${out}${b['c'] === b['g']}${Object.keys(more).length}`;
}
export function numbersIn(xs: number[], s: string): number { const all: unknown[] = [...xs.map((x) => x as unknown), s, null]; let t = 0; for (const v of all) if (typeof v === 'number' && v < 1e9 && v > -1e9) t += v; all.length = 1; return t + all.length; }
interface Cell { v: unknown; next: Cell | null }
export function itself(n: number): number { const c: Cell = { v: n, next: null }; c.v = c; const d: Cell = { v: c, next: c }; c.next = d; return c.v === c && typeof d.v === 'object' ? 1 : -1; }
interface Event { type: string; payload?: unknown }
export function events(n: number, s: string): string { const all: Event[] = [{ type: 'a' }, { type: 'b', payload: n }, { type: 'c', payload: { x: n, y: 4 } }]; return all.map((e) => (e.payload === undefined ? '-' : typeof e.payload === 'number' ? `${e.payload}` : e.type === 'c' ? `${(e.payload as Pt).y}${s}` : '?')).join(); }
export function caughtAny(n: number): string { try { if (n > 0) throw new RangeError('big'); throw n; } catch (e) { const u: unknown = e; return u instanceof Error ? `${u.name}${u.message}` : word(u); } }
function each<T>(xs: T[], f: (x: T) => unknown): unknown[] { const out: unknown[] = []; for (const x of xs) out.push(f(x)); return out; }
export function generic(n: number, s: string): string { return each([n, 2], (x) => (x > 2 ? s : x)).map(word).join() + each([s], (x) => ({ name: x, tags: [] as string[] })).map(word).join(); }
let last: unknown = null;
export function remember(n: number, s: string): string { const was = word(last); last = some(n, s); return was; }
export function objectOnly(n: number): string { const o: object = n > 0 ? { x: n, y: 5 } : [n]; const p: object | null = n > 5 ? o : null; return `${typeof o}${p === null}${p === o}${n > 0 ? (o as Pt).y : 0}`; }
