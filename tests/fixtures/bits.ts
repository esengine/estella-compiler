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
