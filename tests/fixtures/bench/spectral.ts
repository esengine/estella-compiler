// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    spectral.ts — the Benchmarks Game spectral-norm, as a kernel over
 *          three caller-owned Float64Arrays of length n.
 */

/** Sizes the caller allocates, in order: u, v, w — n each. */
export const ARRAYS = [-1, -1, -1];

function a(i: number, j: number): number {
    return 1 / (((i + j) * (i + j + 1)) / 2 + i + 1);
}

function times(out: Float64Array, v: Float64Array): number {
    const n = v.length;
    for (let i = 0; i < n; i++) {
        let s = 0;
        for (let j = 0; j < n; j++) s += a(i, j) * v[j]!;
        out[i] = s;
    }
    return n;
}

function timesTransposed(out: Float64Array, v: Float64Array): number {
    const n = v.length;
    for (let i = 0; i < n; i++) {
        let s = 0;
        for (let j = 0; j < n; j++) s += a(j, i) * v[j]!;
        out[i] = s;
    }
    return n;
}

function atA(out: Float64Array, v: Float64Array, w: Float64Array): number {
    times(w, v);
    return timesTransposed(out, w);
}

export function init(u: Float64Array, v: Float64Array, w: Float64Array): number {
    for (let i = 0; i < u.length; i++) {
        u[i] = 1;
        v[i] = 0;
        w[i] = 0;
    }
    return u.length;
}

export function run(u: Float64Array, v: Float64Array, w: Float64Array, rounds: number): number {
    for (let r = 0; r < rounds; r++) {
        atA(v, u, w);
        atA(u, v, w);
    }
    let vBv = 0;
    let vv = 0;
    for (let i = 0; i < u.length; i++) {
        vBv += u[i]! * v[i]!;
        vv += v[i]! * v[i]!;
    }
    return Math.sqrt(vBv / vv);
}
