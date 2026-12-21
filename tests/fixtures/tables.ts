// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/** Objects used as tables, and collections made of others: every exported function compiles, and answers as TypeScript does. */

interface Pt { x: number; y: number }
type Counts = Record<string, number>;
type ById = { [id: number]: Pt };

const NAMES: Counts = { one: 1, two: 2, '7': 7, '3': 3 };

export function counted(s: string): number { const c: Counts = {}; for (let i = 0; i < s.length; i++) { const k = s.charAt(i); c[k] = (c[k] ?? 0) + 1; } let most = 0; for (const k in c) if (c[k]! > most) most = c[k]!; return most * 100 + Object.keys(c).length; }
export function ordered(a: string, b: string): string { const t: Counts = { [a]: 1, z: 2, 10: 3, 9: 4, [b]: 5, '01': 6 }; t['2'] = 7; let out = ''; for (const k in t) out += `${k}=${t[k]};`; return out; }
export function listed(n: number): string { const t: Counts = { b: n, a: 2 }; t.c = 3; t['a']! += 5; t.b!++; let out = Object.keys(t).length + ''; for (const [k, v] of Object.entries(t)) out += k + v; for (const v of Object.values(t)) out += v; return out; }
export function removed(k: string, n: number): string { const t: Counts = { a: 1, b: 2, c: 3 }; delete t[k]; delete t.a; if (n > 1) t.a = 9; let out = `${'b' in t}${k in t}${Object.hasOwn(t, 'c')}`; for (const x in t) { out += x; delete t.c; } return out; }
export function named(k: string): number { return NAMES[k] ?? -1; }
export function namedAll(): string { let s = ''; for (const [k, v] of Object.entries(NAMES)) s += k + v; return s; }
export function changed(k: string, n: number): number { NAMES[k] = n | 0; NAMES.two! += 1; return NAMES.two! + Object.keys(NAMES).length; }
export function points(n: number): number { const t: Record<string, Pt> = {}; t.p = { x: n, y: 2 }; const p = t.p; p.x += 1; const q = t['q' + n]; if (!q) t.q = p; return t.p.x + (t.q ? t.q.y : 0) + (t.none?.x ?? 5); }
export function missing(k: string): number { const t: Record<string, Pt> = { a: { x: 1, y: 2 } }; return t[k]!.x + 1; }
export function grouped(xs: string[]): string { const by: Record<string, string[]> = {}; for (const x of xs) { if (x === undefined) continue; (by[x.slice(0, 1)] ??= []).push(x); } let out = ''; for (const [k, v] of Object.entries(by)) out += `${k}:${v.length} `; const none = by['nope']; if (!none) out += 'none'; return out; }
export function lists(n: number): number { const t: Record<string, number[]> = { a: [1, 2] }; t.a!.push(3); const b = t.a!; b[0] = 9; t.b = [n | 0]; return t.a![0]! + t.a!.length + t.b.length; }
export function flags(k: string): string { const t: Record<string, boolean> = { a: true, b: false }; t[k] = !t[k]; return `${t.a}${t.b}${t[k] ? 'y' : 'n'}${t.zz === undefined}`; }
export function mixed(n: number, k: string): string { const t: Record<string, number | string | boolean> = { n, s: 'x', b: n > 1 }; t[k] = n > 2 ? 'big' : 1; let out = ''; for (const [name, v] of Object.entries(t)) out += name + (typeof v === 'number' ? v + 1 : typeof v === 'string' ? v.length : v ? 'T' : 'F'); return out; }
export function maybe(k: string, n: number): string { const t: Record<string, number | null> = { a: null, b: 1 }; t[k] = n > 1 ? null : 2; const v = t[k]; return `${v === null}${t.a === null}${t.c === undefined}${t.b ?? 'nil'}`; }
export function byNumber(n: number): string { const t: ById = {}; t[5] = { x: 1, y: 1 }; t[n | 0] = { x: n | 0, y: 2 }; t[2] = { x: 3, y: 3 }; delete t[5]; let out = ''; for (const k in t) out += k; for (const p of Object.values(t)) out += p.y; return out + (t[2]?.x ?? 'x') + (5 in t); }
export function spread(a: string, n: number): string { const base: Counts = { x: 1, y: 2 }; const t: Counts = { ...base, [a]: n | 0, ...NAMES, x: 5 }; base.x = 100; let s = ''; for (const [k, v] of Object.entries(t)) s += k + v; return s; }
export function typed(n: number): number { const t: Record<string, Float32Array> = { a: new Float32Array(3) }; t.a![1] = n; t.b = t.a!; return t.b[1]! + t.b.length; }
export function given(t: Counts, k: string): number { t[k] = 1; delete t.a; t.n = (t.n ?? 0) + 2; let n = 0; for (const x in t) n += x.length; return n; }
export function made(k: string, n: number): Record<string, number> { return { [k]: n, b: 1 }; }
export function madeLists(k: string): Record<string, string[]> { const t: Record<string, string[]> = {}; t[k] = [k, 'x']; return t; }
export function nested(o: { by: Record<string, Pt>; name: string }): number { o.by[o.name] = { x: 1, y: 1 }; let s = 0; for (const p of Object.values(o.by)) { if (p) { p.x += 1; s += p.y; } } return s; }
interface Node { name: string; kids: Record<string, Node>; up: Node | null }
export function tree(n: number): number { const root: Node = { name: 'r', kids: {}, up: null }; for (let i = 0; i < 4; i++) { const kid: Node = { name: `k${i}`, kids: {}, up: root }; root.kids[kid.name] = kid; } let s = n; for (const k of Object.values(root.kids)) s += k.up!.name.length; return s; }
interface Heap { all: Record<string, Heap[]>; any: Record<string, Heap | number> }
export function loops(n: number): number { const h: Heap = { all: {}, any: {} }; h.all.me = [h, h]; h.any.me = h; h.any.n = n; const v = h.any.me; return typeof v === 'object' ? v.all.me!.length : 0; }

export function spreads(n: number, s: string): string { const a = [n, 2], b = [s, 'q']; const c = [0, ...a, 5, ...a], d = [...b, s + '!']; a.push(...[1]); const ps: Pt[] = [{ x: 1, y: n }]; const qs = [...ps, { x: 2, y: 3 }]; qs[0]!.x = 7; return `${c.length}${c[1]}${d.length}${d[2]}${ps[0]!.x}`; }
export function sets(n: number): string { const s = new Set([1, n | 0, 3, 1]); const t = new Set(s); t.add(9); const xs = [...t].sort((a, b) => a - b); const u = new Set(xs.map((x) => x % 2)); return `${s.size}${t.size}${xs.length}${u.size}${Array.from(s).length}`; }
export function maps(n: number): string { const m = new Map<string, number>([['a', 1], ['b', n]]); const c = new Map(m); c.set('c', 3); m.delete('a'); let out = `${m.size}${c.size}`; for (const k of c.keys()) out += k; for (const v of c.values()) out += v; for (const [k, v] of c.entries()) out += k + v; const ks = [...c.keys()]; const es = [...c]; return out + ks.length + es[1]![0] + Array.from(m.values()).length; }
const LEVELS: ReadonlyMap<string, number> = new Map([['low', 1], ['high', 2]]);
const KNOWN = new Set(['a', 'b']);
export function levels(k: string): number { return (LEVELS.get(k) ?? 0) + (KNOWN.has(k) ? 10 : 0); }
export function mapLists(n: number): number { const m = new Map<number, number[]>(); for (let i = 0; i < 5; i++) { const k = i % 2; const xs = m.get(k); if (xs) xs.push(i); else m.set(k, [i]); } const f = new Map<string, boolean>(); f.set('a', n > 1); return m.get(0)!.length * 10 + m.get(1)!.length + (f.get('a') ? 100 : 0); }
export function ranged(n: number): number { const xs = Array.from({ length: Math.abs(n | 0) % 9 }, (_, i) => i * n); const ss = Array.from({ length: 3 }, (_, i) => `v${i}`); return xs.length + ss.length + ss[2]!.length; }
export function filled(n: number): string { const o: { a?: number; b: string | null } = { b: null }; o.a ??= n; o.a ??= 100; o.b ??= 'x'; const v = (o.b ??= 'y'); return `${o.a}${o.b}${v}`; }

// Methods the library has, and the small things beside them.
export function words(s: string, by: string): string { const ws = s.split(by); return `${ws.length}|${ws.join('-')}|${ws.join()}`; }
export function replaced(s: string, a: string, b: string): string { return s.replace(a, b) + '|' + s.replaceAll('b', a); }
export function trimmed(s: string): string { return `[${s.trim()}][${s.trimStart()}][${s.trimEnd()}]`; }
export function padded(s: string, n: number): string { const k = Math.abs(n | 0) % 20; return s.padStart(k, '0') + s.padEnd(k) + String(k).padStart(3, 'ab'); }
export function chars(s: string, i: number): string { const c = s[i]; const last = s.at(-1); return `${c === undefined}${c ?? '-'}${last ?? '-'}${s[0]?.length ?? 0}`; }
export function ends(n: number, i: number): string { const xs = [n, 2, 3], ss = ['a', 'b']; const x = xs.at(i); return `${xs.at(-1)}${x === undefined}${x ?? 'none'}${ss.at(0)!.length}${ss.at(5) === undefined}`; }
export function joinedUp(n: number): string { const xs = [n, 0.5, -0]; const ys = xs.concat([7], 8); xs.reverse(); const ss = ['a', 'b', 'c'].reverse(); return `${xs.join('/')}|${ys.join('')}|${ss.join('')}|${ys.length}`; }
export function numbers(n: number, m: number | string | null): string { return `${Number.isFinite(n)}${Number.isInteger(n)}${Number.isSafeInteger(n)}${Number.isNaN(n)}${isNaN(n)}${isFinite(n)}${Number.isFinite(m)}${Number.isInteger(m)}${Number.MAX_SAFE_INTEGER > n}`; }
const SIZES = { small: 1, 'medium-size': 2, large: 3 };
const LABELS: Record<'a' | 'b', string> = { a: 'first', b: 'second' };
export function picked(n: number): string { const k: keyof typeof SIZES = n > 2 ? 'small' : n > 0 ? 'medium-size' : 'large'; const l = n > 1 ? 'a' : 'b'; return `${SIZES[k]}${LABELS[l]}${SIZES['medium-size']}`; }
export function squares(n: number): number { return n ** 2 + (n + 1) ** 2 + 2 ** 10 + 2 ** -3; }
interface Req { name: string; size?: number; tint?: string; deep?: { a: number } }
export function conditional(n: number, s: string): string { const base: Req = { name: s, size: 1 }; const r: Req = { ...base, ...(n > 1 ? { size: n } : {}), ...(n > 2 && { tint: 'red' }) }; const q: Req = { name: 'q', ...(n > 0 ? { size: 3, deep: { a: n } } : { tint: s }) }; return `${r.size}${r.tint ?? '-'}${q.size ?? '-'}${q.tint ?? '-'}${q.deep?.a ?? '-'}`; }
export function spliced(n: number, m: number): string { const xs = [1, 2, 3, 4, 5]; const cut = xs.splice(n, m, 8, 9); const ss = ['a', 'b', 'c']; const s = ss.shift(); ss.unshift('x', 'y'); ss.splice(-1); const none = [1].splice(0, 1).length; return `${xs.join()}|${cut.join()}|${s ?? ''}${ss.join('')}${none}${'ab'.repeat(Math.abs(n | 0) % 5)}`; }
function limited(n: number, o: { least?: number; most?: number } = {}): number { return Math.min(Math.max(n, o.least ?? -5), o.most ?? 5); }
export function defaults(n: number): number { return limited(n) + limited(n, { least: 0 }) * 10; }
interface Shelf { by?: Record<string, number>; in: Map<string, number> | null; kids: Shelf[] }
export function shelves(n: number): number { const s: Shelf = { in: null, kids: [] }; s.by ??= {}; s.by.a = n; const kid: Shelf = { in: new Map([['k', n]]), kids: [s] }; return (kid.kids[0]!.by?.a ?? 0) + (kid.in?.size ?? 0) + (s.in?.size ?? 10); }
