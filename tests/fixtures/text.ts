// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    text.ts — strings in module functions: run as TypeScript, through the
 *          interpreter and as C, every answer compared by code unit, and every
 *          string the C made released by the end.
 */

export function greet(name: string, n: number): string {
    return `Hello, ${name}! You are #${n}.`;
}

export function describe(x: number, ok: boolean): string {
    return 'x=' + x + ' ok=' + ok + ' half=' + x / 2;
}

export function show(x: number): string {
    return String(x);
}

export function measure(s: string, t: string): number {
    return s.length * 1000 + s.indexOf(t) * 10 + s.lastIndexOf(t) + (s.includes(t) ? 0.5 : 0);
}

export function codes(s: string, i: number): number {
    return s.charCodeAt(i) + s.charCodeAt(0) * 0.001;
}

export function pieces(s: string, a: number, b: number): string {
    return s.slice(a) + '|' + s.slice(a, b) + '|' + s.substring(a) + '|' + s.substring(a, b) + '|' + s.charAt(a) + '|' + s.slice();
}

export function edges(s: string, t: string, at: number): string {
    return `${s.startsWith(t)}${s.startsWith(t, at)}${s.endsWith(t)}${s.endsWith(t, at)}${s.indexOf(t, at)}${s.lastIndexOf(t, at)}${s.includes(t, at)}`;
}

export function order(a: string, b: string): number {
    let r = 0;
    if (a < b) r += 1;
    if (a <= b) r += 2;
    if (a > b) r += 4;
    if (a >= b) r += 8;
    if (a === b) r += 16;
    if (a !== b) r += 32;
    return r;
}

/** Built up in a loop: each pass makes a string and lets the last go. */
export function joinUp(n: number, sep: string): string {
    let out = '';
    for (let i = 0; i < n && i < 40; i++) {
        if (i > 0) out += sep;
        out += i * 1.5;
    }
    return out;
}

export function fromCodes(a: number, b: number, c: number): string {
    return String.fromCharCode(a, b, c) + String.fromCharCode() + String.fromCharCode(a + 65536);
}

/** Returns early from inside a loop: its strings still let go. */
export function firstLong(s: string, n: number): string {
    let cur = '';
    for (let i = 0; i < s.length; i++) {
        cur = cur + s.charAt(i);
        if (cur.length > n) return cur + '…';
    }
    return cur;
}

function wrap(s: string, mark: string): string {
    return mark + s + mark;
}

/** Strings handed to and back from another function, and a call made for nothing. */
export function nested(s: string, depth: number): string {
    let out = s;
    for (let i = 0; i < depth && i < 5; i++) out = wrap(out, i % 2 === 0 ? '<' : '>');
    wrap(out, '!');
    return out.length > 30 ? out.slice(0, 30) : out;
}

/** A string made in the loop's own test, every pass. */
export function countWhile(s: string): number {
    let n = 0;
    while ((s + n).length < 12 && n < 50) n++;
    return n;
}

export function pick(s: string, t: string, which: boolean): string {
    const chosen = which ? s : t;
    return chosen + (which ? 'L' : 'R');
}

export function numbersInText(a: number): number {
    const t = `${a}`;
    return t.length + (t.indexOf('e') >= 0 ? 100 : 0) + (t.indexOf('.') >= 0 ? 1000 : 0);
}

/** A loop that only reads and writes a string local: still never on threads, a string's count is not atomic. */
export function lastPick(a: Float64Array, s: string): number {
    for (let i = 0; i < a.length; i++) {
        a[i] = a[i]! * 2;
        let pick: string = s;
        pick = a[i]! > 4 ? s : pick;
    }
    return a.length;
}
