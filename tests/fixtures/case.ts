// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/** toUpperCase and toLowerCase, of whole strings and parts of them. */

export function upper(s: string): string { return s.toUpperCase(); }
export function lower(s: string): string { return s.toLowerCase(); }
export function both(s: string): string { return `${s.toUpperCase().toLowerCase()}|${s.toLowerCase().toUpperCase()}|${s.length}`; }
export function same(a: string, b: string): string { return `${a.toLowerCase() === b.toLowerCase()}${a.toUpperCase() < b.toUpperCase()}${a.toLowerCase() === a}`; }
export function extension(path: string): string { const dot = path.lastIndexOf('.'); const ext = dot < 0 ? '' : path.slice(dot + 1).toLowerCase(); switch (ext) { case 'png': case 'jpg': return 'image'; case '': return 'none'; default: return ext; } }
export function title(s: string): string { let out = '', start = true; for (let i = 0; i < s.length; i++) { const c = s[i]!; out += start ? c.toUpperCase() : c.toLowerCase(); start = c === ' ' || c === '-'; } return out; }
export function tally(words: string[]): string { const m = new Map<string, number>(); for (const w of words) { const k = w.toLowerCase(); m.set(k, (m.get(k) ?? 0) + 1); } let s = ''; for (const [k, n] of m) s += k + n; return s; }
export function none(xs: string[], i: number): string { try { return xs[i]!.toUpperCase(); } catch (e) { return (e as Error).message; } }
