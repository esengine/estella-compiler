// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    functions.ts — plain functions for the language layer: no engine, no
 *          components, nothing but numbers, booleans and calls. Each export is
 *          run three ways (as TypeScript, through the interpreter, as C) and the
 *          three must agree bit for bit.
 */

const SCALE = 2.5;

export function lerp(a: number, b: number, t: number): number {
    return a + (b - a) * t;
}

export function clamp(x: number, lo: number, hi: number): number {
    let y = x;
    if (y < lo) {
        y = lo;
    } else if (y > hi) {
        y = hi;
    }
    return y;
}

function square(x: number): number {
    return x * x;
}

export function dist2(ax: number, ay: number, bx: number, by: number): number {
    const dx = bx - ax;
    const dy = by - ay;
    return square(dx) + square(dy);
}

/** Every path returns, the last one keeping -0 and NaN as they came. */
export function signum(x: number): number {
    if (x > 0) return 1;
    if (x < 0) return -1;
    return x;
}

export function inside(x: number, lo: number, hi: number): boolean {
    return x >= lo && x <= hi;
}

export const wrap = (x: number, n: number): number => ((x % n) + n) % n;

export function rounding(x: number): number {
    return Math.round(x) + Math.trunc(x / 2) * Math.sign(x) - Math.floor(x) + Math.ceil(x * SCALE);
}

export function pick(flag: boolean, a: number, b: number): number {
    return flag ? a : b;
}

export function either(a: boolean, b: boolean): boolean {
    return (a || b) && !(a && b);
}

/** Calls one written after it. */
export function later(x: number): number {
    return magnitude(x) * 2;
}

function magnitude(x: number): number {
    return Math.max(x, -x);
}

/** A parameter it never reads still compiles without a warning. */
export function ignores(x: number, _unused: number): number {
    return x + 1;
}

/** Exports call exports. */
export function blend(a: number, b: number, t: number): number {
    return lerp(a, b, clamp(t, 0, 1));
}

export function nested(x: number, y: number): number {
    let r = 0;
    if (x > y) {
        if (x > 0) {
            r = x - y;
        } else {
            return Math.min(x, y);
        }
    } else {
        r = y - x;
    }
    return r * 0.5;
}

export function triangle(n: number): number {
    let s = 0;
    for (let i = 0; i < n && i < 1000; i++) s += i;
    return s;
}

/** `continue` in a `for` still takes the step; `break` leaves at once. */
export function skipping(n: number, skip: number, stop: number): number {
    let s = 0;
    for (let i = 0, j = 10; i < 50; i++, j--) {
        if (i === skip) continue;
        if (i === stop) break;
        s = s * 0.5 + i * j;
        if (s > n) continue;
    }
    return s;
}

/** Newton's square root, to a fixed tolerance. */
export function newton(x: number): number {
    if (!(x > 0) || x > 1e300) return x;
    let g = x;
    let steps = 0;
    while (Math.abs(g * g - x) > x * 1e-12 && steps < 200) {
        g = (g + x / g) / 2;
        steps++;
    }
    return g;
}

/** `do` runs once before its test, and its `continue` goes to the test. */
export function collatz(seed: number): number {
    let n = Math.floor(Math.abs(seed)) % 1000 + 1;
    let steps = 0;
    do {
        steps++;
        if (n % 2 === 0) {
            n = n / 2;
            continue;
        }
        n = 3 * n + 1;
    } while (n !== 1 && steps < 500);
    return steps;
}

/** Ends only by returning: nothing breaks out of the loop. */
export function firstAbove(x: number, limit: number): number {
    let i = 0;
    for (;;) {
        if (i * i > limit || i > 100) return i + x;
        i += 1;
    }
}

export function nestedLoops(a: number, b: number): number {
    let acc = 0;
    for (let i = 0; i < 6; i++) {
        let j = 0;
        while (true) {
            if (j >= i) break;
            acc += a * i - b * j;
            j++;
        }
        if (acc > 1e6) break;
    }
    return acc;
}

/** Not in the language layer: it repeats a string, a length only known at run time. */
export function label(): string {
    return 'x'.toLocaleUpperCase();
}

/** Every integer operator, on numbers that wrap, truncate and overflow. */
export function bits(a: number, b: number): number {
    return ((a | b) ^ (a & ~b)) + (a << b) - (a >> b) + (a >>> b) * 0.5 + (b | 0) - (~~a >>> 0);
}

export function shifts(a: number, n: number): number {
    let x = a | 0;
    x <<= n;
    x >>= 3;
    x ^= a;
    x >>>= n & 7;
    x |= 1;
    x &= 0x7fff_ffff;
    x %= 1000;
    return x;
}

/** A 32-bit hash, the way JS code writes one. */
export function hash(seed: number, n: number): number {
    let h = 0x811c9dc5 ^ (seed | 0);
    const count = (n >>> 0) % 64;
    for (let i = 0; i < count; i++) {
        h ^= i * 31 + (seed >>> (i & 15));
        h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
}

export function xorshift(state: number): number {
    let x = state | 0;
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    return (x >>> 0) / 4294967296;
}

export function popcount(v: number): number {
    let x = v >>> 0;
    let c = 0;
    while (x !== 0) {
        x &= x - 1;
        c++;
    }
    return c + Math.clz32(v) * 100;
}

export function narrow(x: number, y: number): number {
    return Math.fround(x) * Math.fround(y) + Math.fround(x * 1e30);
}

export function sum(a: Float64Array): number {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i]!;
    return s;
}

/** Writes through: the caller's array is what changed. */
export function scale(a: Float32Array, k: number): number {
    for (let i = 0; i < a.length; i++) a[i] = a[i]! * k;
    return a.length;
}

/** Reads one past the end, which is undefined in JS and NaN here; neither is below `lo`. */
export function raise(a: Int32Array, lo: number): number {
    let n = 0;
    for (let i = 0; i <= a.length; i++) {
        if (a[i]! < lo) {
            a[i] = lo;
            n++;
        }
    }
    return n;
}

/** Conversions on store, and stores that are no write: a negative and a fractional index. */
export function bytes(a: Uint8Array, b: Uint8ClampedArray, v: number): number {
    for (let i = 0; i < a.length; i++) a[i] = v * i;
    for (let i = 0; i < b.length; i++) b[i] = v * i - 3.5;
    a[-1] = 5;
    a[1.5] = 7;
    b[-0] = b[-0]! + 1;
    return a[0]! + b[0]! + a[a.length - 1]!;
}

export function narrowInts(a: Int16Array, b: Uint16Array, c: Int8Array, d: Uint32Array, v: number): number {
    const n = Math.min(a.length, b.length, c.length, d.length);
    for (let i = 0; i < n; i++) {
        a[i] = v * (i + 1);
        b[i] = -v * i;
        c[i] = c[i]! + 1;
        d[i] = a[i]! * b[i]!;
    }
    return a[0]! - c[0]! + d[0]!;
}

function total(a: Float64Array, from: number): number {
    let s = 0;
    for (let i = from; i < a.length; i++) s += a[i]!;
    return s;
}

/** Passes an array on to a function. */
export function tail(a: Float64Array, b: Float64Array): number {
    return total(a, 1) - total(b, 2);
}

/** In place, the way a kernel sorts. */
export function insertionSort(a: Float64Array): number {
    for (let i = 1; i < a.length; i++) {
        const v = a[i]!;
        let j = i - 1;
        while (j >= 0 && a[j]! > v) {
            a[j + 1] = a[j]!;
            j--;
        }
        a[j + 1] = v;
    }
    return a.length > 0 ? a[0]! : -1;
}

export interface Vec {
    x: number;
    y: number;
}

interface Body {
    pos: Vec;
    vel: Vec;
    mass: number;
    alive: boolean;
}

export function length(v: Vec): number {
    return Math.sqrt(v.x * v.x + v.y * v.y);
}

export function add(a: Vec, b: Vec): Vec {
    return { x: a.x + b.x, y: a.y + b.y };
}

function scaled(v: Vec, k: number): Vec {
    const r = { x: v.x * k, y: v.y * k };
    return r;
}

/** Writes through to the caller's object, its nested ones included, and through an alias. */
export function advance(b: Body, dt: number): number {
    if (!b.alive) return 0;
    const d = scaled(b.vel, dt);
    b.pos.x += d.x;
    b.pos.y = b.pos.y + d.y;
    const p = b.pos;
    p.x = p.x - b.mass * 0.001;
    if (b.mass <= 1) b.alive = false;
    return length(b.pos);
}

export function spawn(x: number, y: number, heavy: boolean): Body {
    const b = { pos: { x, y }, vel: { x: -y, y: x }, mass: heavy ? 10 : 1, alive: true };
    b.vel.x *= 0.5;
    return b;
}

/** An object a call made, changed, then returned. */
export function midpoint(a: Vec, b: Vec): Vec {
    const s = add(a, b);
    s.x /= 2;
    s.y = s.y / 2;
    return s;
}

/** A new object each pass of a loop. */
export function orbit(v: Vec, n: number): number {
    let t = 0;
    for (let i = 0; i < 5 && i < n; i++) {
        const q = { x: v.x + i, y: v.y * i };
        t += length(q);
    }
    return t;
}

export function forward(a: Vec): Vec {
    return scaled(a, 3);
}

/** Returns nothing, and may leave early. */
export function fill(a: Float64Array, v: number): void {
    for (let i = 0; i < a.length; i++) a[i] = v * i;
    if (v > 100) return;
    a[0] = -1;
}

/** Calls for what a call does, dropping what it returns. */
export function fillTwice(a: Float64Array, v: number): number {
    fill(a, v);
    fill(a, v + 1);
    const p = { x: v, y: v };
    add(p, p);
    sum(a);
    return a.length;
}

/**
 * Counted and stepped loops from any start: -0, a fraction, NaN, outside the
 * array. Each start is clamped where JS itself would never end (a step that
 * does not change a huge number), and -0 survives the clamp.
 */
export function walkers(a: Float64Array, start: number, stop: number): number {
    let s = 0;
    const from = Math.max(start, -20);
    const end = Math.min(stop, 30);
    for (let i = from; i < end; i++) s += a[i]! + a[i - 1]! * 0.5;
    let j = start;
    while (j < end + 3 && j > -5) {
        s += a[j]!;
        a[j + 1] = s;
        j += 2;
    }
    let k = end;
    while (k > start && k > -30) {
        s -= a[k]! * 0.25;
        k -= 1;
    }
    // A -0 that no step touched is still -0.
    return s + (j === 0 ? 1 / j : j) - (k === 0 ? 1 / k : k);
}

/** Two locals closing on each other, held in by the test alone, carrying elements between them. */
export function reverse(a: Int32Array, lo: number, hi: number): number {
    let i = Math.max(lo, -20);
    let j = Math.min(hi, 40);
    while (i < j) {
        const t = a[i]!;
        a[i] = a[j]!;
        a[j] = t;
        i++;
        j--;
    }
    return (i === 0 ? 1 / i : i) * 3 - j;
}

/** A speculated whole number that outgrows 2^52: the fast copy hands it to the plain one mid-loop. */
export function doubling(a: Int32Array, n: number): number {
    let x = a[0]!;
    for (let i = 0; i < n && i < 1100; i++) x = x + x + 1;
    return x;
}

/** Independent passes: each writes out[i] from inputs it only reads; runs on threads when they do not overlap. */
export function blendInto(out: Float64Array, a: Float64Array, b: Float32Array, t: number): number {
    for (let i = 0; i < out.length; i++) {
        const x = a[i]!;
        const y = b[i]!;
        let w = x * (1 - t);
        if (y > x) w = w + y * t;
        out[i] = w;
    }
    return out.length;
}

/** A pass with a loop of its own, and an array read and written at the same place. */
export function rowSums(sums: Float64Array, grid: Float64Array, width: number): number {
    const rows = sums.length;
    for (let r = 0; r < rows; r++) {
        let s = sums[r]!;
        for (let c = 0; c < width && c < 64; c++) s += grid[r * 8 + c]! * 0.5;
        sums[r] = s;
    }
    return rows;
}

/** Not independent: each pass reads what the one before wrote. */
export function prefix(a: Float64Array): number {
    for (let i = 1; i < a.length; i++) a[i] = a[i]! + a[i - 1]!;
    return a.length;
}

/**
 * 1 / (0 - i) for a whole-number local that is 0 is +Infinity. GCC 16 folds `0.0 - (double)i` into
 * `-(double)i`, which is -0 there, so an int64 local is read back as a double through a function.
 */
export function zeroMinus(n: number): number {
    let i = 0;
    for (let k = 0; k < (n | 0) % 3; k++) i += k;
    return 1 / (0 - i);
}
