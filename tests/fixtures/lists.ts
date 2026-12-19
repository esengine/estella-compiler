// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    lists.ts — arrays of numbers in module functions: run as TypeScript,
 *          through the interpreter and as C, every element compared bit for
 *          bit, holes and keys that are not indices included, and every array
 *          the C made released by the end.
 */

export function sum(xs: number[]): number {
    let t = 0;
    for (let i = 0; i < xs.length; i++) t += xs[i]!;
    return t;
}

export function squares(n: number): number[] {
    const out: number[] = [];
    for (let i = 0; i < n && i < 50; i++) out.push(i * i);
    return out;
}

export function literal(a: number, b: number): number[] {
    return [a, b, a + b, a * b, 0.5, -0];
}

/** push and pop, and what each answers. */
export function stack(xs: number[], v: number): number {
    const n = xs.push(v, v + 1);
    const top = xs.pop()!;
    return n * 1000 + top + xs.length * 0.5;
}

/** A write past the end leaves holes; a length set shortens or grows with holes. */
export function holes(xs: number[], k: number): number[] {
    const at = (k | 0) & 7;
    xs[at] = 7;
    xs.length = at + 3;
    xs[xs.length + 2] = 9;
    return xs;
}

/** Keys that are not indices: kept beside the elements, read back by the same key. */
export function keys(xs: number[], k: number): number {
    const key = k | 0;
    xs[key] = 5;
    xs[-1] = 2;
    xs[1.5] = 3;
    return xs[key]! + xs[-1]! * 10 + xs[1.5]! * 100 + xs.length * 1000;
}

export function search(xs: number[], v: number, from: number): number {
    return xs.indexOf(v) + xs.indexOf(v, from) * 100 + (xs.includes(v) ? 10000 : 0) + (xs.includes(v, from) ? 100000 : 0);
}

export function pieces(xs: number[], a: number, b: number): number[] {
    const s = xs.slice(a, b);
    const t = xs.slice(a);
    const u = xs.slice();
    return [s.length, t.length, u.length, sum(s), sum(t)];
}

export function filled(n: number, v: number, a: number, b: number): number[] {
    const xs: number[] = [];
    xs.length = (n | 0) & 15;
    xs.fill(v, a, b);
    return xs.fill(v + 1, b);
}

/** Two names for one array: a write through either shows through both. */
export function shared(xs: number[]): number {
    const ys = xs;
    ys.push(4);
    ys[0] = ys[ys.length - 1]! + 1;
    return xs.length * 10 + xs[0]!;
}

function grow(xs: number[], v: number): number {
    return xs.push(v);
}

/** Compound writes take the array and the key once, as JS does: each grow here pushes once. */
export function bump(xs: number[], k: number): number[] {
    xs[grow(xs, 0) - 1]! += 1;
    xs[grow(xs, 5) - 2]! *= 2;
    xs[(k | 0) & 3]!++;
    return xs;
}

/** An array handed to another function and changed there. */
export function viaCall(xs: number[]): number {
    grow(xs, 1);
    grow(xs, grow(xs, 2));
    return xs.length;
}

/** NaN is found where a NaN is, never in a hole (a hole is undefined to includes). */
export function findNaN(xs: number[]): number {
    const ys: number[] = [1];
    ys[3] = 2;
    return (xs.includes(NaN) ? 1 : 0) + (xs.includes(0 / 0, 1) ? 2 : 0) + (ys.includes(NaN) ? 4 : 0) + (ys.indexOf(NaN) + 1) * 8;
}

/** A local pointed at one array after another: each let go as the next takes its place. */
export function shrink(xs: number[]): number {
    let cur = xs.slice();
    let n = 0;
    while (cur.length > 0 && n < 20) {
        cur = cur.slice(1);
        n++;
    }
    cur = [n];
    return n + cur[0]!;
}

/** === on arrays: the same one, not the same numbers. */
export function identity(xs: number[], ys: number[]): number {
    const zs = xs;
    const copy = xs.slice();
    return (xs === zs ? 1 : 0) + (xs === ys ? 2 : 0) + (xs !== copy ? 4 : 0) + (copy === copy ? 8 : 0);
}

/** A whole number speculated from a push: when the guard fails, the push is not made twice. */
export function pushOnce(xs: number[], a: Int32Array, v: number): number[] {
    const n = a[0]! + xs.push(v);
    xs[3]! -= v;
    return [n, xs.length];
}

/** push takes every value before it pushes any: both see the length before. */
export function pushReads(xs: number[]): number[] {
    xs.push(xs.length, xs.length * 10, xs.pop()! | 0);
    return xs;
}

/** A slice from past a length just set: GCC once read the copy as past the grown block (fuzz seed 4240). */
export function sliceAfterLength(xs: number[]): number[] {
    xs.length = 2;
    return xs.slice(7);
}
