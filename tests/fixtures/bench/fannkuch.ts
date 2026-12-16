// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    fannkuch.ts — the Benchmarks Game fannkuch-redux, as a kernel over
 *          three caller-owned Int32Arrays of length n: integers only.
 */

/** Sizes the caller allocates, in order: perm1, perm, count — n each. */
export const ARRAYS = [-1, -1, -1];

export function init(perm1: Int32Array, perm: Int32Array, count: Int32Array): number {
    for (let i = 0; i < perm1.length; i++) {
        perm1[i] = i;
        perm[i] = 0;
        count[i] = 0;
    }
    return perm1.length;
}

/** The maximum flips, and the checksum, as `maxFlips * 1e6 + checksum`. */
export function run(perm1: Int32Array, perm: Int32Array, count: Int32Array, rounds: number): number {
    const n = perm1.length;
    let checksum = 0;
    let maxFlips = 0;
    let permCount = 0;
    let r = n;
    for (;;) {
        while (r !== 1) {
            count[r - 1] = r;
            r--;
        }
        for (let i = 0; i < n; i++) perm[i] = perm1[i]!;
        let flips = 0;
        let k = perm[0]!;
        while (k !== 0) {
            let i = 0;
            let j = k;
            while (i < j) {
                const t = perm[i]!;
                perm[i] = perm[j]!;
                perm[j] = t;
                i++;
                j--;
            }
            flips++;
            k = perm[0]!;
        }
        if (flips > maxFlips) maxFlips = flips;
        checksum += (permCount & 1) === 0 ? flips : -flips;
        for (;;) {
            if (r === n || permCount >= rounds) return maxFlips * 1e6 + checksum;
            const first = perm1[0]!;
            for (let i = 0; i < r; i++) perm1[i] = perm1[i + 1]!;
            perm1[r] = first;
            count[r] = count[r]! - 1;
            if (count[r]! > 0) break;
            r++;
        }
        permCount++;
    }
}
