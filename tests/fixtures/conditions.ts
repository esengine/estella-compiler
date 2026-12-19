// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * Comparisons under `&&`, `||` and `!` (ssa.ts branchOn): each tells the side it leads to what it found, so an index
 * two comparisons hold inside an array reads it without a check, and a counter they bound is an int32.
 */

/** Both bounds in one loop condition. */
export function bothBounds(xs: Float64Array, n: number): number {
    let s = 0;
    let i = 0;
    while (i < n && i < xs.length) {
        s = s + i / 2 + xs[i]!;
        i = i + 1;
    }
    return s + i;
}

/** An index checked on both sides before it is read. */
export function inBox(xs: Float64Array, x: number): number {
    const k = x | 0;
    if (k >= 0 && k < xs.length) return xs[k]!;
    return -1;
}

/** Out of range on either side leaves early; what is after knows it is inside. */
export function earlyOut(xs: Float64Array, x: number): number {
    const k = x | 0;
    if (k < 0 || k >= xs.length) return -1;
    return xs[k]! * 2;
}

/** A negated condition: the loop runs while the counter is not past the end. */
export function notPast(xs: Float64Array): number {
    let s = 0;
    let i = 0;
    while (!(i >= xs.length)) {
        s = s + xs[i]!;
        i = i + 1;
    }
    return s;
}

/** A choice on two comparisons. */
export function chosen(xs: Float64Array, x: number): number {
    const k = x | 0;
    return k >= 0 && k < xs.length ? xs[k]! : 0;
}

/** The right side of `&&` as a value knows the left held. */
export function guardedValue(xs: Float64Array, x: number): number {
    const k = x | 0;
    const big = k < xs.length && k >= 0 && xs[k]! > 1;
    return big ? 1 : 0;
}

/** `!` over `||`: inside when neither side is out. */
export function neither(xs: Float64Array, x: number): number {
    const k = x | 0;
    if (!(k < 0 || k >= xs.length)) return xs[k]!;
    return 0;
}

/** A condition the comparisons do not settle: the read keeps its check. */
export function oneSide(xs: Float64Array, x: number): number {
    const k = x | 0;
    if (k >= 0 || k < xs.length) return xs[k]!;
    return 0;
}

/** A number as a condition: true unless 0, -0 or NaN, through `if` and through `!`. */
export function truthy(x: number, xs: Float64Array): number {
    const k = x | 0;
    let n = 0;
    if (x) n = n + 1;
    if (!x) n = n + 2;
    if (!k && k < xs.length) n = n + 4;
    return n;
}
