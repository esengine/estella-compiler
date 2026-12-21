// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * Sets and Maps in module functions: every function here compiles, and answers
 * as TypeScript does, through the interpreter and as C: SameValueZero keys
 * (NaN is NaN, -0 is +0), entries in the order first added, a walk that reaches
 * what is added during it and passes over what is deleted before it gets there.
 */

export interface Hit { at: number; w: number }

/** How many distinct values, NaN and -0 among them. A hole would add undefined, so each value is made a number. */
export function distinct(xs: number[]): number {
    const seen = new Set<number>();
    for (const x of xs) seen.add(Math.round(x));
    seen.add(NaN);
    seen.add(-0);
    seen.add(0);
    return seen.size;
}

/** The values in the order first seen, each once, summed with weights by place. */
export function firstOrder(xs: number[]): number {
    const seen = new Set<number>();
    for (let i = 0; i < xs.length; i++) seen.add(Math.floor(xs[i]!) % 5);
    let k = 1;
    let out = 0;
    for (const v of seen) {
        out += v * k;
        k *= 10;
    }
    return out;
}

/** Deleting while walking: an entry deleted ahead is passed over, one added is reached. */
export function walkChanging(n: number): number {
    const s = new Set<number>();
    const m = (n | 0) % 7;
    for (let i = 0; i < m; i++) s.add(i);
    let out = 0;
    for (const v of s) {
        out = out * 3 + v;
        if (v === 1) s.delete(3);
        if (v === 2 && s.size < 10) s.add(100 + v);
        if (v === 4) s.delete(4);
    }
    return out + s.size * 1000 + (s.has(3) ? 1 : 0) + (s.has(4) ? 2 : 0);
}

/** A key added again after a delete goes to the end. */
export function readded(): number {
    const s = new Set<number>();
    s.add(1); s.add(2); s.add(3);
    s.delete(1);
    s.add(1);
    let out = 0;
    for (const v of s) out = out * 10 + v;
    s.clear();
    s.add(7);
    for (const v of s) out = out * 10 + v;
    return out;
}

/** Counting by key in a Map of numbers. */
export function counts(xs: number[]): number {
    const m = new Map<number, number>();
    for (const x of xs) {
        const k = Math.floor(x) % 4;
        m.set(k, m.has(k) ? m.get(k)! + 1 : 1);
    }
    let out = 0;
    for (const [k, v] of m) out = out * 100 + k * 10 + v;
    return out + (m.has(-1) ? 1 : 0);
}

/** A Map of strings, keyed by strings. */
export function names(n: number): string {
    const m = new Map<string, string>();
    m.set('a', 'alpha');
    m.set('b', 'beta');
    if (n > 0) m.set('a', 'again');
    if (n > 1) m.delete('b');
    let out = '';
    for (const [k, v] of m) out = `${out}${k}=${v};`;
    return out + (m.get('b') === undefined ? 'no b' : 'b');
}

/** A Set of strings, made from text. */
export function letters(s: string): number {
    const seen = new Set<string>();
    for (let i = 0; i < s.length; i++) seen.add(s.charAt(i));
    return seen.size + (seen.has('a') ? 100 : 0);
}

/** A Map of objects: one object under two keys is one object. */
export function shared(n: number): number {
    const m = new Map<number, Hit>();
    const h: Hit = { at: 1, w: 2 };
    m.set(1, h);
    m.set(2, h);
    m.set(3, { at: 3, w: (n | 0) % 5 });
    m.get(1)!.w = 9;
    let out = 0;
    for (const [, v] of m) out += v.w;
    m.delete(2);
    return out * 10 + m.size;
}

/** An object read from a Map outlives the Map its local let go of. */
export function outlives(n: number): number {
    let m = new Map<number, Hit>();
    m.set(1, { at: n, w: 7 });
    const h = m.get(1)!;
    m = new Map<number, Hit>();
    return h.w * 10 + m.size;
}

/** A key read in a walk outlives the Set it came from. */
export function keptKey(s: string): string {
    let seen = new Set<string>();
    seen.add(`${s}!`);
    let last = '';
    for (const k of seen) last = k;
    seen = new Set<string>();
    return last;
}

/** A Map handed to another local, and the first let go of. */
export function handed(n: number): number {
    let a = new Map<string, Hit>();
    a.set('x', { at: n, w: 3 });
    const b = a;
    a = new Map<string, Hit>();
    const h = b.get('x')!;
    b.delete('x');
    return h.w + b.size * 10 + a.size;
}
