// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    forms.ts — ways of writing things that ordinary TypeScript is full of (tests/forms.test.ts): enums, a `let`
 *          given its value later, numbers read out of text and written as it, objects made where they are handed over,
 *          arrays written where they are walked, spreads into Math.max, methods written in an object, `new Array(n)`.
 */
export enum Level { Debug, Info = 5, Warn, Error = Info * 2 }
export enum Side { Left = 'left', Right = 'right' }
const enum Bits { A = 1 << 0, B = 1 << 3, Both = A | B }

export function enums(n: number): string {
    const at: Level = n > 0 ? Level.Warn : Level['Debug'];
    const side = n % 2 === 0 ? Side.Left : Side.Right;
    switch (at) {
        case Level.Debug: return `debug ${side}`;
        case Level.Warn: return `${side === Side.Left ? Level.Error : Level.Info} ${(n | 0) & Bits.Both}`;
        default: return 'no';
    }
}

interface Item { readonly level: Level; readonly side: Side; n: number }
export function enumFields(xs: number[]): number {
    const items: Item[] = xs.map((n, i) => ({ level: i % 2 ? Level.Info : Level.Error, side: n < 0 ? Side.Left : Side.Right, n }));
    let sum = 0;
    for (const x of items) if (x.level === Level.Error && x.side !== Side.Left) sum += x.n;
    return sum;
}

export function enumIndex(xs: number[], s: string): string {
    const by: Record<Side, number> = { [Side.Left]: 3, [Side.Right]: xs.length };
    const names: Record<Level, string> = { [Level.Debug]: 'd', [Level.Info]: s, 6: 'w', [Level.Error]: `e${s}` };
    const words = ['zero', s, 'two'];
    return `${xs[Level.Debug] ?? 'none'} ${xs[Level.Info] ?? 'none'} ${words[Level.Debug]} ${by[Side.Left]} ${by[s.length > 2 ? Side.Left : Side.Right]} ${names[Level.Info]}${names[xs.length > 1 ? Level.Error : Level.Warn]}`;
}

export function later(n: number, s: string): string {
    let word: string;
    let size: number;
    if (n > 3) { word = s + '!'; size = n; } else if (n > 0) { word = 'small'; size = -1; } else { word = s; size = 0; }
    let all: number[];
    try { all = [size, word.length]; } catch { all = []; }
    return `${word}${size}${all.length}`;
}

export function laterSwitch(side: number): number {
    const s: Side = side > 0 ? Side.Left : Side.Right;
    let sign: number;
    switch (s) { case Side.Left: sign = -1; break; case Side.Right: sign = 1; break; }
    return sign * 2;
}

export function laterInLoop(xs: number[]): number {
    let sum = 0;
    for (const x of xs) {
        let part: { a: number; b: number };
        if (x > 0) part = { a: x, b: 1 }; else part = { a: 1, b: x };
        part.a += 1;
        sum += part.a * part.b;
    }
    return sum;
}

export function read(s: string): number { return Number(s); }
export function readPlus(s: string): number { return +s + 1; }
export function readFloat(s: string): number { return parseFloat(s) + Number.parseFloat(s); }
export function readInt(s: string): number { return parseInt(s); }
export function readBase(s: string, radix: number): number { return parseInt(s, radix); }
export function readHex(s: string): number { return parseInt(s.slice(1), 16) + Number.parseInt(`${s}7`, 8); }
export function readAny(x: number | string | boolean | null | undefined): number { return Number(x); }
export function readMaybe(x: number | undefined): number { return Number(x ?? 0) + Number(x); }
export function readFlag(b: boolean): number { return Number(b) + +b + Number(null) + Number(); }
export function readEach(xs: string[]): number {
    let sum = 0;
    for (let i = 0; i <= xs.length; i++) { const x = Number(xs[i]); if (x === x) sum += x; }
    return sum;
}

export function fixed(x: number): string { return `${x.toFixed(2)} ${x.toFixed()} ${(x / 3).toFixed(1)}`; }
export function fixedAt(x: number, d: number): string { return x.toFixed(d); }
export function shown(x: number): string { return x.toString() + (x > 0).toString() + 'a'.toString(); }
export function based(x: number): string { return `${x.toString(16)} ${x.toString(2)} ${x.toString(36)} ${x.toString(10)}`; }
export function basedAt(x: number, radix: number): string { return x.toString(radix); }
export function hexOf(r: number, g: number): string {
    const part = (v: number): string => Math.round(Math.min(Math.max(v, 0), 1) * 255).toString(16).padStart(2, '0');
    return `#${part(r)}${part(g)}`;
}

interface Options { readonly scale?: number; readonly name?: string }
function sized(n: number, options: Options = {}): string { return `${options.name ?? 'x'}${n * (options.scale ?? 1)}`; }
export function options(n: number): string {
    return sized(n) + sized(n, { scale: 3 }) + sized(n, n > 1 ? { name: 'big' } : {}) + sized(n, { name: 'q', scale: n });
}
interface Point { x: number; y: number }
const dot = (a: Point, b: Point): number => a.x * b.x + a.y * b.y;
const point = (x: number, y: number): Point => ({ x, y });
export function made(x: number): number { return dot({ x, y: 2 }, point(x, 3)) + dot(point(1, x), { x: 4, y: 5 }); }

export function walked(x: number): string {
    let out = '';
    for (const side of ['left', 'right'] as const) out += side.length > 4 ? side : `${side}${x}`;
    for (const [a, b] of [[0, 1], [x, 2], [-1, x]] as const) out += `,${a * b}`;
    for (const n of [1, 2, x]) { if (n > 2) break; out += n; }
    for (const [i, w] of ['a', 'b', 'c'].entries()) out += `${i}${w}`;
    return out;
}
const CORNERS = [[-1, -1], [1, -1], [1, 1]] as const;
export function corners(x: number): number {
    let sum = 0;
    for (const [a, b] of CORNERS) sum = sum * 3 + a * x + b;
    for (const [i, [a, b]] of CORNERS.entries()) sum += i * a - b;
    return sum;
}
/** What is walked is the tuple itself, read as it stands when each element's turn comes. */
export function changing(x: number): string {
    const at: [number, number, number] = [x, 2, 3];
    const seen: readonly [number, number, number] = at;
    let out = '';
    for (const n of seen) { out += `${n} `; at[2] = n + 1; }
    for (const n of at) { out += `${n} `; at[1] = 9; }
    for (const [i, n] of at.entries()) out += `${i}:${n} `;
    return out;
}
export function placed(xs: number[]): number {
    let sum = 0;
    for (const [i, x] of xs.entries()) { if (x < 0) continue; sum += i * x; }
    for (const i of xs.keys()) sum += i;
    for (const x of xs.values()) sum -= x;
    for (const [i] of (xs.length > 2 ? xs : []).entries()) sum += i;
    return sum;
}
export function letters(s: string): string {
    let out = '';
    for (const ch of s) { if (ch === 'a') continue; out = ch + out; }
    return `${out}${[...s].length}`;
}
export function points(s: string): string {
    let out = '';
    for (const ch of s) out += `${ch.codePointAt(0)!.toString(16)},`;
    return out + String.fromCodePoint(0x1f600, 65) + (s.codePointAt(1) ?? -1);
}
export function unpaired(s: string): number { let n = 0; for (const ch of s + s.slice(1)) n = n * 3 + ch.length + (ch.codePointAt(0) ?? 0) % 7; return n; }

export function most(xs: number[]): number { return Math.max(...xs) - Math.min(0, ...xs, 5); }
export function mostOf(xs: number[], y: number): number { return Math.max(...xs.slice(1), y, ...xs) + Math.min(...new Set([y, xs.length])); }
export function size(x: number, y: number): number { const at: [number, number] = [x, y]; return Math.max(...at) - Math.min(...at, 3); }

interface Step { readonly name: string; run(x: number): number; stop?(): void }
export function methods(n: number): number {
    let stopped = 0;
    const add: Step = { name: 'add', run(x) { return x + n; }, stop() { stopped += n; } };
    const twice: Step = { name: 'twice', run(x: number): number { return add.run(add.run(x)); } };
    let sum = 0;
    for (const s of [add, twice]) { sum += s.run(s.name.length); s.stop?.(); }
    return sum * 100 + stopped;
}

export function filled(n: number): number {
    const xs: number[] = new Array(n & 7).fill(2);
    const ys = new Array<number>(n & 3);
    for (let i = 0; i < ys.length; i++) ys[i] = i * 2;
    const names: string[] = new Array<string>(n & 3).fill('ab');
    const none: number[] = new Array();
    none.length = n & 1;
    return xs.reduce((a, b) => a + b, 0) * 100 + ys.length + (ys[1] ?? 7) + names.join('').length + none.length + new Array(1, 2, n).length;
}
export function sizedArray(n: number): number { const xs: number[] = new Array(n); return xs.length; }
export function cutTo(xs: number[], n: number): number { xs.length = n; return xs.length; }
