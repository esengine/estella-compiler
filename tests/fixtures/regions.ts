// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * Loops speculated in (facts.ts regions): numbers that come in whole and stay whole held as int64 in a fast copy,
 * a fraction at the entry or partway through going on in the loop as written.
 */

/** A bound and a stride from parameters: whole at the entry, or not. */
export function strided(xs: Float64Array, w: number, h: number): number {
    let s = 0;
    for (let y = 0; y < h && y < 64; y++) {
        for (let x = 0; x < w && x < 64; x++) {
            const i = y * w + x;
            s = s + (i < xs.length ? xs[i]! : 1);
        }
    }
    return s;
}

/** A local that starts at a parameter and is stepped by another: a fraction partway through hands it back. */
export function stepped(xs: Float64Array, start: number, step: number): number {
    let s = 0;
    let k = start;
    for (let n = 0; n < 40; n++) {
        s = s + (k >= 0 && k < xs.length ? xs[k]! : 0.5);
        k = k + step;
        if (n === 20) k = k + 0.25 * (step & 1);
    }
    return s + k;
}

/** Two loops, each its own region, left by break and by return. */
export function twoLoops(xs: Float64Array, a: number, b: number): number {
    let j = a;
    let t = 0;
    let n = 0;
    while (j < xs.length && n < 100) {
        n = n + 1;
        if (xs[j]! < 0) break;
        t = t + xs[j]!;
        j = j + 2;
    }
    let m = b;
    while (m > 0 && n < 200) {
        n = n + 1;
        if (m < xs.length && xs[m]! > 100) return t + m;
        m = m - 3;
    }
    return t + j + m;
}

/** A region in a function that calls itself: its assumption must not reach the call's answer. */
export function recursive(xs: Float64Array, n: number, d: number): number {
    if (!(d >= 0 && d < 3)) return n / 2;
    let s = 0;
    let i = 0;
    while (i < n && i < 8) {
        s = s + recursive(xs, i, d + 1) + (i < xs.length ? xs[i]! : 0);
        i = i + 1;
    }
    return s;
}

/**
 * A counter a parameter bounds, read as a double: the fast copy's entry checks an int32 holds the bound, and the
 * counter is an int32 there; a bound past int32 (2 ** 31, a fraction) runs the loop as written.
 */
export function halves(xs: Float64Array, n: number): number {
    let s = 0;
    let i = 0;
    while (i < n) {
        if (i >= xs.length) break;
        s = s + i / 2 + xs[i]!;
        i = i + 1;
    }
    return s + i;
}
