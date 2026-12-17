// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * Numbers computed as integers (reprs.ts): bitwise operators on any double, their results added, compared,
 * stored and indexed by, a >>> past 2^31, shifts past 31, Math.imul and Math.clz32, and operands with calls.
 */

export function ors(a: number, b: number): number {
    return (a | b) + (a & b) - (a ^ b);
}

export function shifts(a: number, b: number): number {
    return (a << b) + (a >> b) + (a >>> b);
}

export function toUnsigned(a: number): number {
    const u = a >>> 0;
    return u > 2147483647 ? u - (a | 0) : u + 1;
}

export function hash(xs: Float64Array): number {
    let h = 2166136261 | 0;
    for (let i = 0; i < xs.length; i++) h = Math.imul(h ^ (xs[i]! | 0), 16777619);
    return (h >>> 0) + Math.clz32(h);
}

export function cells(xs: Float64Array, w: number): number {
    let s = 0;
    const n = (w | 0) & 7;
    for (let i = 1; i + n < xs.length; i++) {
        const v = (xs[i]! | 0) + ((xs[i - 1]! | 0) << 1) + (xs[i + n]! & 255);
        s = (s + (v >>> 3)) | 0;
    }
    return s ^ n;
}

export function indexBy(xs: Float64Array, k: number): number {
    const i = (k | 0) & 15;
    if (i < xs.length) xs[i] = xs[i]! + (k >> 2);
    const j = k >>> 28;
    return j < xs.length ? xs[j]! : -1;
}

export function compares(a: number, b: number): number {
    const x = a | 0;
    const y = b >>> 0;
    return (x < y ? 1 : 0) + (x === (y | 0) ? 2 : 0) + ((a & 7) <= (b & 7) ? 4 : 0);
}

function bump(xs: Float64Array, v: number): number {
    if (xs.length > 0) xs[0] = xs[0]! + 1;
    return v + (xs.length > 0 ? xs[0]! : 0);
}

export function ordered(xs: Float64Array, a: number): number {
    return (bump(xs, a) | 0) + (bump(xs, a) << 1) - ((xs.length > 0 ? xs[0]! : 0) & 3);
}

export function hashInts(xs: Int32Array, out: Uint8Array): number {
    let h = 2166136261 | 0;
    for (let i = 0; i < xs.length; i++) {
        h = Math.imul(h ^ xs[i]!, 16777619);
        if (i < out.length) out[i] = h >>> 24;
    }
    return h >>> 0;
}

export function narrowStores(us: Uint32Array, ss: Int16Array, bs: Int8Array, cs: Uint8ClampedArray, k: number): number {
    let t = 0;
    for (let i = 0; i < us.length; i++) {
        const u = us[i]!;
        const v = (u >>> 1) ^ (k | 0);
        if (i < ss.length) ss[i] = v;
        if (i < bs.length) bs[i] = v - 200;
        if (i < cs.length) cs[i] = v & 511;
        us[i] = u + (v & 3);
        t = (t + (i < ss.length ? ss[i]! : 0) + (i < bs.length ? bs[i]! : 0)) | 0;
    }
    return t;
}

export function outside(xs: Int32Array, k: number): number {
    const v = xs[k | 0]!;
    return (v | 1) + (v > 0 ? 1 : 0);
}

/** An element given to a local a fast copy speculates whole: a missing one is undefined, which its guard must see. */
export function speculatedElement(a: Int32Array, n: number): number {
    let x = a[0]!;
    for (let i = 0; i < n && i < 1100; i++) x = x + x + 1;
    return x;
}
