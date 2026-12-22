// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * Functions that call each other in a cycle, each written before the one it calls: every one lowers against the
 * others' signatures. A depth is bounded by its argument, NaN and infinities taken as 0, so a drawn input never
 * runs deep.
 */

interface Pt { x: number; y: number }

/** Two that call each other, the first written before the second. */
export function isEven(n: number): boolean {
    const k = n > 0 && n < 1e6 ? Math.floor(n) % 40 : 0;
    return k === 0 ? true : isOdd(k - 1);
}

export function isOdd(n: number): boolean {
    const k = n > 0 && n < 1e6 ? Math.floor(n) % 40 : 0;
    return k === 0 ? false : isEven(k - 1);
}

/** Three around one cycle, with statements and a loop: each step's sum handed on. */
function stepA(n: number, acc: number): number {
    if (n <= 0) return acc;
    let s = acc;
    for (let i = 0; i < 3; i++) s = s * 0.5 + i;
    return stepB(n - 1, s);
}

function stepB(n: number, acc: number): number {
    if (n <= 0) return acc + 1;
    return stepC(n - 1, acc * 3 - 2);
}

function stepC(n: number, acc: number): number {
    return n <= 0 ? acc : stepA(n - 1, acc + n);
}

/** A cycle started from outside it, with a bounded count. */
export function cycle(n: number, start: number): number {
    return stepA(n > 0 && n < 1e6 ? Math.floor(n) % 30 : 0, start);
}

/** Strings made around a cycle: each side owns what it makes, and lets go of it. */
export function spell(n: number): string {
    const k = n > 0 && n < 1e6 ? Math.floor(n) % 12 : 0;
    return k === 0 ? '.' : `a${tail(k - 1)}`;
}

function tail(n: number): string {
    return n === 0 ? '!' : spell(n) + 'b';
}

/** An array of objects walked by two functions in turn, each reading what the other leaves. */
export function walk(ps: Pt[], at: number): number {
    if (at >= ps.length || at < 0) return 0;
    const p = ps[at]!;
    return p.x + back(ps, at + 1);
}

function back(ps: Pt[], at: number): number {
    if (at >= ps.length) return 0;
    const p = ps[at]!;
    p.y = p.y + 1;
    return p.y * 2 + walk(ps, at + 1);
}

/** A cycle one of whose members is outside the subset: the cycle, and a caller of it, are left out. */
export function loud(n: number): string {
    return n > 0 ? quiet(n - 1) : 'x'.toLocaleUpperCase();
}

export function quiet(n: number): string {
    return n > 0 ? loud(n - 1) : '';
}

export function callsQuiet(n: number): number {
    return quiet(n).length;
}
