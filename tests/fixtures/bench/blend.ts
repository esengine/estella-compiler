// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    blend.ts — two layers mixed element by element, as an image or a
 *          particle buffer is: what a vectorising compiler and a parallel loop
 *          both take whole.
 */

/** Sizes the caller allocates, in order: out, x, y — n each. */
export const ARRAYS = [-1, -1, -1];

export function init(out: Float32Array, x: Float32Array, y: Float32Array): number {
    for (let i = 0; i < out.length; i++) {
        out[i] = 0;
        x[i] = (i % 251) / 251;
        y[i] = (i % 127) / 127;
    }
    return out.length;
}

export function run(out: Float32Array, x: Float32Array, y: Float32Array, rounds: number): number {
    for (let r = 0; r < rounds; r++) {
        const t = r / rounds;
        const u = 1 - t;
        for (let i = 0; i < out.length; i++) out[i] = x[i]! * t + y[i]! * u + out[i]! * 0.5;
    }
    let total = 0;
    for (let i = 0; i < out.length; i += 64) total += out[i]!;
    return total;
}
