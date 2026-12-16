// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    mandelbrot.ts — escape counts over a square of the plane, one pixel
 *          per element: passes independent of each other, the kind a parallel
 *          loop shares across threads.
 */

/** Sizes the caller allocates: the pixels, width * width of them. */
export const ARRAYS = [-1];

export function init(out: Int32Array): number {
    for (let i = 0; i < out.length; i++) out[i] = 0;
    return out.length;
}

export function run(out: Int32Array, width: number): number {
    for (let i = 0; i < out.length; i++) {
        const px = i % width;
        const py = (i - px) / width;
        const cx = (px / width) * 3 - 2;
        const cy = (py / width) * 3 - 1.5;
        let x = 0;
        let y = 0;
        let k = 0;
        while (k < 200) {
            const xx = x * x;
            const yy = y * y;
            if (xx + yy > 4) break;
            y = 2 * x * y + cy;
            x = xx - yy + cx;
            k++;
        }
        out[i] = k;
    }
    let total = 0;
    for (let i = 0; i < out.length; i++) total += out[i]!;
    return total;
}
