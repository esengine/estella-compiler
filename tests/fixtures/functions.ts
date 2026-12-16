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
export function ignores(x: number, unused: number): number {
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

/** Not in the language layer yet: a loop. */
export function triangle(n: number): number {
    let s = 0;
    for (let i = 0; i < n; i++) s += i;
    return s;
}

/** Not in the language layer: it returns a string. */
export function label(): string {
    return 'x';
}
