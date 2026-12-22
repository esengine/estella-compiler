// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    lib/text.ts
 * @brief   String and array methods written in the language itself, compiled into a module that calls one.
 *
 * @details Lowered by this compiler and kept as src/lib.generated.ts, which tests/lib.test.ts writes and checks.
 *          Each answers as ECMAScript's method of the name does; what one does not take is refused where it is called.
 */

/** `s.split(by)`. */
export function split(s: string, by: string): string[] {
    const out: string[] = [];
    if (by.length === 0) {
        for (let i = 0; i < s.length; i++) out.push(s.charAt(i));
        return out;
    }
    let from = 0;
    for (let at = s.indexOf(by); at >= 0; at = s.indexOf(by, from)) {
        out.push(s.slice(from, at));
        from = at + by.length;
    }
    out.push(s.slice(from));
    return out;
}

/** What `to` puts in place of `what`, found at `at`: `$&`, `$$`, `` $` `` and `$'` stand for what they do in JS. */
function placed(s: string, what: string, to: string, at: number): string {
    let from = 0;
    let out = '';
    for (let i = to.indexOf('$'); i >= 0; i = to.indexOf('$', from)) {
        const c = to.charAt(i + 1);
        const given = c === '$' || c === '&' || c === '`' || c === '\'';
        out += to.slice(from, i);
        out += c === '$' ? '$' : c === '&' ? what : c === '`' ? s.slice(0, at) : c === '\'' ? s.slice(at + what.length) : '$';
        from = given ? i + 2 : i + 1;
    }
    return from === 0 ? to : out + to.slice(from);
}

/** `s.replace(what, to)` of two strings: the first alone. */
export function replace(s: string, what: string, to: string): string {
    const at = s.indexOf(what);
    return at < 0 ? s : s.slice(0, at) + placed(s, what, to, at) + s.slice(at + what.length);
}

/** `s.replaceAll(what, to)` of two strings. */
export function replaceAll(s: string, what: string, to: string): string {
    const step = Math.max(1, what.length);
    let out = '';
    let from = 0;
    for (let at = s.indexOf(what); at >= 0; at = at + step > s.length ? -1 : s.indexOf(what, at + step)) {
        out += s.slice(from, at) + placed(s, what, to, at);
        from = at + what.length;
    }
    return out + s.slice(from);
}

/** Whether the code unit is one `trim` cuts: WhiteSpace and LineTerminator. */
function blank(c: number): boolean {
    return c === 32 || (c >= 9 && c <= 13) || (c >= 160 && (c === 160 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029
        || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff));
}

export function trimStart(s: string): string {
    let i = 0;
    while (i < s.length && blank(s.charCodeAt(i))) i++;
    return s.slice(i);
}

export function trimEnd(s: string): string {
    let n = s.length;
    while (n > 0 && blank(s.charCodeAt(n - 1))) n--;
    return s.slice(0, n);
}

export function trim(s: string): string {
    return trimStart(trimEnd(s));
}

/** What `padStart` and `padEnd` add to `s`. */
function padding(s: string, length: number, by: string): string {
    const n = Math.floor(length) - s.length;
    if (!(n > 0) || by.length === 0) return '';
    let out = by;
    while (out.length < n) out += out;
    return out.slice(0, n);
}

export function padStart(s: string, length: number, by: string): string {
    return padding(s, length, by) + s;
}

export function padEnd(s: string, length: number, by: string): string {
    return s + padding(s, length, by);
}

/** `s.repeat(times)`: a RangeError where that is no length. */
export function repeat(s: string, times: number): string {
    const n = times !== times ? 0 : Math.trunc(times);
    // The one length the language itself throws a RangeError for.
    if (n < 0 || n * s.length > 536870888 || n - n !== 0) return `${new Uint8Array(-1).length}`;
    let out = '';
    for (let bit = 1, piece = s; bit <= n && s.length > 0; bit *= 2) {
        if (Math.floor(n / bit) % 2 === 1) out += piece;
        if (bit * 2 <= n) piece += piece;
    }
    return out;
}

/** The RangeError of a number of digits, or a radix, that is none. */
export function noDigits(): string {
    return `${new Uint8Array(-1).length}`;
}

/** The RangeError of a length that is none. */
export function noLength(): number {
    return new Uint8Array(-1).length;
}

/** Where the code point at `i` ends: past two units where they are a pair. */
export function pointEnd(s: string, i: number): number {
    const c = s.charCodeAt(i);
    if (c < 0xd800 || c >= 0xdc00 || i + 1 >= s.length) return i + 1;
    const d = s.charCodeAt(i + 1);
    return d >= 0xdc00 && d < 0xe000 ? i + 2 : i + 1;
}

/** `s.codePointAt(i)`. */
export function pointAt(s: string, at: number): number | undefined {
    const i = at !== at ? 0 : Math.trunc(at);
    if (i < 0 || i >= s.length) return undefined;
    const c = s.charCodeAt(i);
    return pointEnd(s, i) === i + 1 ? c : (c - 0xd800) * 1024 + (s.charCodeAt(i + 1) - 0xdc00) + 0x10000;
}

/** `String.fromCodePoint(c)`. */
export function fromPoint(c: number): string {
    if (!(c >= 0 && c <= 0x10ffff && Math.trunc(c) === c)) return noDigits();
    return c < 0x10000 ? String.fromCharCode(c) : String.fromCharCode(0xd800 + ((c - 0x10000) >> 10), 0xdc00 + ((c - 0x10000) & 1023));
}

/** `[...s]`: each code point. */
export function points(s: string): string[] {
    const out: string[] = [];
    for (let i = 0; i < s.length;) {
        const end = pointEnd(s, i);
        out.push(s.slice(i, end));
        i = end;
    }
    return out;
}

/** `Math.max(...xs)`. */
export function largest(xs: number[]): number {
    // Infinity, written as the file this is kept in can hold it.
    let out = -1 / 0;
    for (let i = 0; i < xs.length; i++) out = Math.max(out, xs[i]!);
    return out;
}

/** `Math.min(...xs)`. */
export function least(xs: number[]): number {
    let out = 1 / 0;
    for (let i = 0; i < xs.length; i++) out = Math.min(out, xs[i]!);
    return out;
}

/** `s.at(i)`, from the end where `i` is negative. */
export function charFrom(s: string, i: number): string | undefined {
    const k = i !== i ? 0 : Math.trunc(i);
    return s[k < 0 ? k + s.length : k];
}

export function join(xs: string[], by: string): string {
    let out = '';
    for (let i = 0; i < xs.length; i++) {
        const x: string | undefined = xs[i];
        if (i > 0) out += by;
        out += x ?? '';
    }
    return out;
}

export function joinNumbers(xs: number[], by: string): string {
    let out = '';
    for (let i = 0; i < xs.length; i++) {
        const x: number | undefined = xs[i];
        if (i > 0) out += by;
        if (x !== undefined) out += `${x}`;
    }
    return out;
}
