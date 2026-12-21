// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/** Unions: every exported function compiles, and answers as TypeScript does. */

interface Circle { kind: 'circle'; r: number; label?: string }
interface Box { kind: 'box'; w: number; h: number; tags: string[] }
interface Line { kind: 'line'; w: string; next: Shape | null }
type Shape = Circle | Box | Line;
type Num = { op: 'n'; v: number };
type Bin = { op: '+' | '*'; l: Expr; r: Expr };
type Expr = Num | Bin;
type Value = number | string | boolean | null;

function shape(n: number): Shape { const k = Math.abs(n | 0) % 3; if (k === 0) return { kind: 'circle', r: n }; if (k === 1) return { kind: 'box', w: n, h: 2, tags: ['a', 'b'] }; return { kind: 'line', w: 'w' + n, next: null }; }
function area(s: Shape): number { switch (s.kind) { case 'circle': return s.r * s.r * 3; case 'box': return s.w * s.h; case 'line': return s.w.length + (s.next ? area(s.next) : 0); } }
export function areas(n: number): number { const list: Shape[] = [shape(n), shape(n + 1), shape(n + 2)]; list.push({ kind: 'line', w: 'xy', next: list[0]! }); return list.reduce((a, s) => a + area(s), 0); }
export function describe(n: number): string { const s = shape(n); if (s.kind === 'circle') return `c${s.r}${s.label ?? '-'}`; if (s.kind === 'box') { s.w += 1; s.tags.push('z'); return `b${s.w}${s.tags.length}`; } return s.w + (s.next === null); }
export function same(n: number): boolean { const c: Circle = { kind: 'circle', r: n }; const s: Shape = c; c.r = 5; return s === c && s.kind === 'circle' && s.r === 5; }
export function has(n: number): number { const s = shape(n); return ('r' in s ? 1 : 0) + ('w' in s ? 10 : 0) + ('next' in s ? 100 : 0); }
function run(e: Expr): number { if (e.op === 'n') return e.v; const l = run(e.l), r = run(e.r); return e.op === '+' ? l + r : l * r; }
export function evaluate(n: number): number { const two: Expr = { op: 'n', v: 2 }; return run({ op: '+', l: { op: '*', l: two, r: { op: 'n', v: n } }, r: two }); }
export function falls(n: number): string { let out = ''; switch (Math.abs(n | 0) % 6) { case 0: out += 'z'; case 1: out += 'o'; break; case 2: case 3: out += 't'; if (n > 2) break; out += 'u'; break; default: out += 'd'; } return out; }
export function words(s: string): number { switch (s) { case 'a': return 1; case '': return 2; case 'abc': { const k = 3; return k; } } return 0; }
export function looped(n: number): number { let s = 0; for (let i = 0; i < 6; i++) { switch (i % 3) { case 0: continue; case 1: s += 10; break; default: s += n; } s++; } return s; }

function show(v: Value): string { if (v === null) return 'nil'; if (typeof v === 'number') return `n${v + 1}`; if (typeof v === 'string') return `s${v.length}${v}`; return v ? 'yes' : 'no'; }
export function shown(n: number, s: string, b: boolean): string { const vs: Value = n > 2 ? n : n > 0 ? s : n < -1 ? b : null; return show(vs) + show(n) + show(s) + show(b) + show(null) + `${vs}`; }
export function either(n: number | string, m: number | string): boolean { return n === m; }
export function pick(n: number | string): number { return typeof n === 'string' ? n.length : n * 2; }
function auto(v: number | 'auto'): number { return v === 'auto' ? -1 : v; }
export function autoOr(n: number): number { return auto(n) + auto('auto') + auto(n > 1 ? 'auto' : n); }
export function kindOf(v: number | string | boolean | undefined): string { return typeof v; }
export function byType(v: number | string | number[]): number { switch (typeof v) { case 'number': return v; case 'string': return v.length; default: return v.length * 100; } }
export function list(v: number | number[]): number { if (Array.isArray(v)) { let s = 0; for (const x of v) s += x; return s; } return v; }
export function lengths(v: string | number[] | string[]): number { return v.length; }
export function truthy(v: number | string | null): number { return v ? 1 : 0; }
export function orElse(v: number | string | undefined, d: string): string { const x = v ?? d; return `${x}:${v || 'none'}`; }
export function made(n: number): number | string { return n > 1 ? n : 'small'; }
export function madeNil(n: number): number | string | null | undefined { return n > 5 ? n : n > 1 ? 'mid' : n > 0 ? null : undefined; }
interface Opts { size: number | [number, number]; name: string | Circle; on?: boolean | 'maybe' }
export function opts(n: number): string { const o: Opts = { size: n > 1 ? n : [n, 2], name: n > 2 ? 'x' : { kind: 'circle', r: 1 } }; if (n > 3) o.on = 'maybe'; const { size } = o; const a = typeof size === 'number' ? size : size[0] + size[1]; return `${a}${typeof o.name === 'string' ? o.name : o.name.r}${o.on === 'maybe' ? '?' : o.on ? 't' : 'f'}`; }
export function given(o: { v: number | string; w?: boolean | number }): string { o.v = typeof o.v === 'number' ? 'was number' : 7; return `${o.v}${o.w ?? 'none'}`; }
let held: number | string | Circle = 0;
export function hold(n: number, s: string): string { const was = held; held = n > 2 ? { kind: 'circle', r: n } : n > 0 ? s : n; return typeof was === 'object' ? `o${was.r}` : typeof was === 'number' ? `n${was}` : was; }
type Cb = number | ((x: number) => number);
function call(c: Cb, x: number): number { return typeof c === 'function' ? c(x) : c; }
export function callbacks(n: number): number { const cs: number[] = [call(n, 1), call((x) => x + n, 5)]; return cs[0]! * 10 + cs[1]!; }
class Dog { constructor(public name: string) {} bark(): string { return this.name + '!'; } }
export function pets(n: number): string { const p: Dog | string = n > 1 ? new Dog('rex') : 'cat'; return p instanceof Dog ? p.bark() : p; }
interface Base { id: number; name: string }
export function spreads(n: number, s: string): string { const b: Base & { extra: number } = { id: n, name: s, extra: 1 }; const c = { ...b, name: 'over' }; b.id = 99; const d: Circle = { ...{ kind: 'circle' as const, r: n }, label: s }; const e: Shape = { ...d, r: 3 }; return `${c.id}${c.name}${c.extra}${d.label}${e.kind === 'circle' ? e.r + (e.label ?? '') : ''}`; }
type Event2 = { type: 'move'; x: number; y: number } | { type: 'key'; code: string } | { type: 'quit' };
export function events(n: number): string { const log: string[] = []; const on = (e: Event2): void => { switch (e.type) { case 'move': log.push(`m${e.x + e.y}`); break; case 'key': log.push(e.code); break; case 'quit': log.push('q'); } }; on({ type: 'move', x: n, y: 1 }); on({ type: 'key', code: 'K' }); on({ type: 'quit' }); return log.reduce((a, x) => a + x, ''); }
type Result = { ok: true; value: number } | { ok: false; error: string };
function parse(n: number): Result { return n > 0 ? { ok: true, value: n } : { ok: false, error: `bad ${n}` }; }
export function results(n: number): string { const r = parse(n); return r.ok ? `v${r.value}` : r.error; }
export function shapesIn(ss: Shape[]): number { let s = 0; for (const x of ss) { if (!x) continue; if (x.kind === 'box') s += x.tags.length; else if (x.kind === 'circle') { x.r += 1; s += x.r; } else s += 1000; } return s; }
export function answered(s: Circle | Box): Circle | Box { if (s.kind === 'circle') return { kind: 'box', w: s.r, h: 1, tags: [] }; return s; }
/** Said to be of more types than it is made of, and made one of them. */
export function widened(n: number): string { let v = n as number | string; if (n > 2) v = `${v}!`; const s = { kind: 'circle', r: n } as Shape; return `${typeof v === 'string' ? v.length : v}${s.kind}`; }
/** One kind has `r` a number, another a string, and the last none. */
type Mark = { kind: 'c'; r: number; tag?: string } | { kind: 'b'; r: string; xs: number[] } | { kind: 'n'; w: number };
function mark(f: Mark): number { switch (f.kind) { case 'c': return f.r + (f.tag?.length ?? 1); case 'b': return f.r.length + f.xs.length; case 'n': return f.w; } }
export function marks(n: number): number { return mark({ kind: 'c', r: n }) + mark({ kind: 'b', r: 'ab', xs: [n] }) + mark({ kind: 'n', w: n }); }
/** What a call changed under a test TypeScript still trusts: a member of what is not there throws, as in JS. */
let loose = 0 as number | string | number[] | Circle;
let fig = { kind: 'circle', r: 1 } as Shape;
let maybe: number[] | null = null;
function change(n: number): void { loose = n; fig = { kind: 'circle', r: n }; maybe = n > 1 ? null : [n]; }
export function staleText(n: number): number { loose = 'abc' as typeof loose; if (typeof loose === 'string') { change(n); return loose.charCodeAt(0); } return 0; }
export function staleTags(n: number): number { fig = shape(1); if (fig.kind === 'box') { change(n); return fig.tags.length; } return 0; }
export function stalePush(n: number): number { fig = shape(1); if (fig.kind === 'box') { change(n); fig.tags.push('q'); } return 0; }
export function staleList(n: number): number { maybe = [1] as typeof maybe; if (maybe) { change(n); const t = maybe; return t.length; } return 0; }
/** Kinds that each keep something else under one name. */
type Track = { type: 'pos'; clips: { at: number; x: number }[]; end: { stop: boolean } } | { type: 'say'; clips: { at: number; text: string }[]; end: { word: string } } | { type: 'none'; clips: number[]; end?: undefined };
function trackLength(t: Track): number { switch (t.type) { case 'pos': return t.clips.reduce((s, c) => s + c.x, 0) + (t.end.stop ? 1 : 0); case 'say': return t.clips.reduce((s, c) => s + c.text.length, t.end.word.length); default: return t.clips.length; } }
export function tracks(n: number, s: string): string { const ts: Track[] = [{ type: 'pos', clips: [{ at: 0, x: n }], end: { stop: n > 1 } }, { type: 'say', clips: [{ at: 1, text: s }], end: { word: 'fin' } }, { type: 'none', clips: [1, 2] }]; let out = ''; for (const t of ts) out += `${trackLength(t)},`; const first = ts[0]!; if (first.type === 'pos') first.clips.push({ at: 2, x: 3 }); return out + trackLength(first); }
export function trackOf(t: Track): number { return trackLength(t); }

/** One name for something else in each: numbers, objects, a table or text. */
interface Clip { kind: 'clip'; bindings: number[]; note?: string }
interface Gear { kind: 'gear'; bindings: { at: number; name: string }[]; note: number[] }
interface Uni { kind: 'uni'; bindings: Record<string, number>; on: boolean }
interface Text { kind: 'text'; bindings: string | null }
type Bound = Clip | Gear | Uni | Text;
function bound(n: number, s: string): Bound {
    switch (Math.abs(n | 0) % 4) {
        case 0: return { kind: 'clip', bindings: [n, 2] };
        case 1: return { kind: 'gear', bindings: [{ at: n, name: s }], note: [1, 2, 3] };
        case 2: return { kind: 'uni', bindings: { [s]: n, z: 1 }, on: n > 3 };
        default: return { kind: 'text', bindings: n > 5 ? s : null };
    }
}
function size(b: Bound): number { switch (b.kind) { case 'clip': return b.bindings.length + (b.note ?? '').length; case 'gear': b.bindings.push({ at: 1, name: 'x' }); return b.bindings.length * 10 + b.note.length; case 'uni': { let t = 0; for (const k in b.bindings) t += b.bindings[k]! > 0 ? 100 : 1; return t; } case 'text': return b.bindings?.length ?? -1; } }
export function boundSizes(n: number, s: string): string { const all = [bound(n, s), bound(n + 1, s), bound(n + 2, s), bound(n + 3, s)]; return all.map((b) => size(b)).join() + all.map((b) => b.kind).join(''); }
export function rebound(n: number, s: string): string { const b = bound(n, s); if (b.kind === 'clip') { b.bindings = [...b.bindings, n]; b.bindings[0]! += 1; const c: Clip = { ...b, note: s }; return `${c.bindings.join()}${c.note ?? ''}`; } if (b.kind === 'gear') { b.bindings = []; return `${b.bindings.length}${b.note.length}`; } if (b.kind === 'text') { b.bindings = 'new'; return b.bindings; } return 'u'; }
export function boundOut(n: number, s: string): Clip | Gear | Text { const b = bound(n, s); return b.kind === 'uni' ? { kind: 'text', bindings: s } : b; }
export function boundIn(b: Bound, more: number): number { if (b.kind === 'uni') { b.bindings['more'] = more; return b.on ? 1 : 0; } if (b.kind === 'clip') { b.bindings.push(more); return b.bindings.length; } return b.kind === 'gear' ? b.bindings.length + b.note.length : b.bindings === null ? -1 : b.bindings.length; }
