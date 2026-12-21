// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/** WeakMaps and WeakSets: every exported function compiles, and answers as TypeScript does. */

interface Pt { x: number; y: number }
interface Info { hits: number; tags: string[] }
class App { constructor(public name: string) {} }

const infos = new WeakMap<Pt, Info>();
function infoOf(p: Pt): Info { let i = infos.get(p); if (!i) { i = { hits: 0, tags: [] }; infos.set(p, i); } i.hits++; return i; }
export function hits(n: number): string { const a: Pt = { x: n, y: 1 }, b: Pt = { x: n, y: 1 }; infoOf(a).tags.push('t'); infoOf(a); return `${infoOf(a).hits}${infoOf(b).hits}${infos.has(a)}${infoOf(a).tags.join()}`; }
const kept: Pt[] = [];
export function keep(n: number): number { const p: Pt = { x: n, y: 2 }; kept.push(p); if (kept.length > 5) kept.shift(); let t = 0; for (const q of kept) t += infoOf(q).hits; return t; }

const names = new WeakMap<App, string>();
const seen = new WeakSet<App>();
export function apps(s: string, n: number): string {
    const a = new App(s), b = new App('b');
    names.set(a, `${s}!`);
    names.set(a, `${s}?`);
    if (n > 0) seen.add(a);
    seen.add(b);
    const gone = names.delete(b);
    return `${names.get(a) ?? '-'}${names.get(b) ?? '-'}${seen.has(a)}${seen.has(b)}${gone}${names.delete(a)}${names.has(a)}`;
}
/** One whose value holds other keys, and one that is let go of while it has some. */
export function nested(n: number): number {
    const chain = new WeakMap<Pt, Pt>();
    const first: Pt = { x: 1, y: n };
    let at = first;
    for (let i = 0; i < 6; i++) { const next: Pt = { x: i, y: at.y + 1 }; chain.set(at, next); at = next; }
    let steps = 0;
    for (let p: Pt | undefined = first; p; p = chain.get(p)) steps++;
    return steps * 100 + at.y;
}
interface Ring { name: string; next: Ring | null }
export function rings(n: number): string { const marks = new WeakMap<Ring, number>(); let out = 0; for (let i = 0; i < 4; i++) { const a: Ring = { name: 'a', next: null }, b: Ring = { name: 'b', next: a }; a.next = b; marks.set(a, i + n); marks.set(b, i); out += marks.get(a.next.next!)! - n; } return `${out > 0}`; }
