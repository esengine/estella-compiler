// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    order.ts — operands that call functions writing the array the
 *          others read. JS takes operands left to right; C leaves most orders
 *          open, so the compiled code must fix it.
 */

function bump(a: Float64Array, k: number): number {
    for (let i = 0; i < a.length; i++) a[i] = a[i]! * 2 + k;
    return a[0]!;
}
function tag(a: Float64Array, s: string): string {
    a[0] = a[0]! + s.length;
    return s + (a[0]! | 0);
}
export function both(a: Float64Array): number {
    return bump(a, 1) - bump(a, 3);
}
export function readThenCall(a: Float64Array): number {
    return a[0]! + bump(a, 2) * a[1]!;
}
export function mx(a: Float64Array): number {
    return Math.max(bump(a, 1), bump(a, 3) * 0.5);
}
export function stores(a: Float64Array): number {
    a[a[1]! > 3 ? 1 : 0] = bump(a, 5);
    a[1]! += bump(a, 7);
    return a[0]! + a[1]!;
}
export function obj(a: Float64Array): number {
    const o = { x: bump(a, 1), y: a[0]!, z: bump(a, 2) };
    return o.x * 3 + o.y * 5 + o.z;
}
export function texts(a: Float64Array, s: string): string {
    return tag(a, s) + (a[0]! | 0) + tag(a, 'x') + String(bump(a, 1) | 0) + s.slice(bump(a, 0) > 0 ? 1 : 0, a.length);
}
export function branchy(a: Float64Array, s: string, c: boolean): string {
    const t = c ? tag(a, s) : 'none';
    return (c && tag(a, 'y').length > 2 ? 'long' : 'short') + t + (a[0]! | 0);
}

/** An integer index that pushes, and a value that reads the length the push left: the index goes first. */
export function pushIndex(a: Float64Array, xs: number[], k: number): number {
    a[(xs.push(k) ^ 1) & 3] = a.length & (k / xs.length);
    a[0] = xs.push(2) + xs.length;
    return a[0]! + a[1]! + a[2]! + a[3]!;
}
