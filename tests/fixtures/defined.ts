// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * Objects and strings known not to be undefined (ssa.ts `defined`, ranges.ts): a field read once checks its object,
 * and a later statement reads the next without; within one expression, or after a check on one path, each still
 * checks, as C may take a call's arguments in any order.
 */

interface Pt { x: number; y: number }

function two(a: number, b: number): number { let t = b; for (let i = 0; i < 3; i++) t += a; return t; }

/** Both fields in one call: C may read either first, so each checks. */
export function inOneCall(ps: Pt[], k: number): number {
    const p = ps[k | 0]!;
    return two(p.x, p.y);
}

/** Read once, then statement after statement without. */
export function statements(ps: Pt[]): number {
    let s = 0;
    for (let i = 0; i < ps.length; i++) {
        const p = ps[i]!;
        s = s + p.x;
        s = s + p.y * 2;
        p.x = s;
    }
    return s;
}

/** A check behind `&&` ran on one path only: the read after it checks again. */
export function behindAnd(ps: Pt[], k: number): number {
    const p = ps[k | 0]!;
    const big = k > 3 && p.x > 1;
    return (big ? 1 : 0) + p.y;
}

/** A local given another object after its check is not known any more. */
export function reassigned(ps: Pt[], k: number): number {
    let p = ps[0]!;
    let s = p.x;
    p = ps[k | 0]!;
    s = s + p.y;
    return s;
}

/** A string an array gave: its first method checks it, the next does not. */
export function words(ws: string[], k: number): number {
    const w = ws[k | 0]!;
    const n = w.length;
    return n + w.indexOf('a') + w.charCodeAt(0);
}

interface Bag { n: number; pts: Pt[] }

/** A compound write through a once-read element, with an array local to let go of: on the unwinding path GCC once
 *  threaded the element's undefined check into the release and warned of the poisoning memset (fuzz seed 2855). */
export function unwindRelease(xs: number[], b: Bag): number {
    const kept: number[] = xs.fill(1, 3);
    b.pts[7]!.y -= 32;
    return kept.length;
}
