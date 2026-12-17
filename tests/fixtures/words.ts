// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * Arrays of strings in module functions: every function here compiles, and
 * answers as TypeScript does, through the interpreter and as C. An element
 * that is not there is undefined, as JS has it: joined it is "undefined",
 * compared it is itself only, and a method of it throws.
 */

export function joinAll(ws: string[], sep: string): string {
    let out = '';
    for (let i = 0; i < ws.length; i++) out += (i > 0 ? sep : '') + ws[i];
    return out;
}

export function lengths(ws: string[]): number {
    let n = 0;
    for (let i = 0; i < ws.length; i++) n += ws[i]!.length;
    return n;
}

export function made(n: number): string[] {
    const out: string[] = [];
    for (let i = 0; i < (n | 0) % 7; i++) out.push(String(i) + 'é');
    return out;
}

export function shout(ws: string[]): number {
    for (let i = 0; i < ws.length; i++) ws[i] += '!';
    return ws.length;
}

export function count(ws: string[], w: string, from: number): number {
    return ws.indexOf(w, from) + (ws.includes(w) ? 100 : 0);
}

/** includes() of undefined finds a hole; indexOf() finds only an element that is undefined. */
export function holes(ws: string[]): number {
    return (ws.includes(ws[100]!) ? 1 : 0) + ws.indexOf(ws[100]!) * 10;
}

/** undefined is itself only: not "undefined", not less or more than anything. */
export function compare(ws: string[]): number {
    let k = 0;
    if (ws[9] === ws[10]) k += 1;
    if (ws[9] === 'undefined') k += 2;
    if (ws[9]! < 'zzz' || ws[9]! >= '') k += 4;
    if (ws.length > 1 && ws[0]! < ws[1]!) k += 8;
    return k;
}

/** Made a string, undefined is "undefined": in a template, String(), a join, and as what a search looks for. */
export function shown(ws: string[]): string {
    const t = `${ws[5]}`;
    return t + '|' + String(ws[6]) + '|' + ('' + ws[7]) + '|' + 'xundefinedy'.indexOf(ws[8]!) + '|' + (t === 'undefined');
}

export function first(ws: string[]): string {
    return ws[0]!;
}

export function edit(ws: string[], w: string, k: number): number {
    ws[(k | 0) % 9] = w;
    ws[-1] = w + w;
    ws.fill(w.slice(1), 3);
    const t = ws.slice(1);
    ws.length = (k | 0) & 3;
    return t.length + (ws.pop() === undefined ? 0 : 1) + ws.push(w, w);
}

/** A method of an element that is not there throws, after the write before it. */
export function late(ws: string[], w: string): string {
    ws.push(w);
    return ws[9]!.charAt(0);
}

export interface Book { title: string; lines: string[] }

export function bookLines(b: Book): number {
    b.lines.push(b.title);
    b.title = b.lines.length > 1 ? b.lines[0]! : 'none';
    return b.lines.length;
}

export function makeBook(ws: string[]): Book {
    return { title: ws.length > 0 ? ws[0]! : '', lines: ws.slice(0) };
}

function touch(ws: string[]): number {
    ws[0] = 'touched';
    return 1;
}

/** A method of undefined throws when it is read: the argument that would write the array is never taken. */
export function receiverFirst(ws: string[]): number {
    const t: string = ws[9]!.substring(touch(ws));
    return t.length + ws[1]!.indexOf('a', touch(ws));
}

function head(w: string): number {
    return w.slice(0, 2).length;
}

/** A loop calling a function that may throw (a method of a string, in a module with arrays of strings): on one thread. */
export function headsInLoop(ws: string[], out: Float64Array): number {
    for (let i = 0; i < out.length; i++) out[i] = head('abc') + i;
    return ws.length;
}
