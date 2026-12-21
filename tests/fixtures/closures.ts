// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/** Functions as values: every exported function compiles, and answers as TypeScript does. */

type Op = (a: number, b: number) => number;
interface Hit { at: number; tag: string }
interface Handlers { onHit?: (h: Hit) => void; score: (n: number) => number }

function apply(f: Op, a: number, b: number): number { return f(a, b); }
function add(a: number, b: number): number { return a + b; }
function twice(f: (x: number) => number, x: number): number { return f(f(x)); }
const mul: Op = (a, b) => a * b;

export function literal(a: number, b: number): number { return apply((x, y) => x - y * 2, a, b) + apply(add, a, b) + apply(mul, a, b); }
export function fewer(a: number): number { return apply((x) => x + 1, a, 5) + apply(() => 7, a, 5); }
export function captured(k: number, x: number): number { const m = k * 2; return twice((v) => v * m + k, x); }
export function counter(n: number): number { let c = 0; const inc = (): number => ++c; for (let i = 0; i < 3; i++) inc(); c += n; return inc() * 100 + c; }
export function shared(n: number): number { let total = n; const add2 = (x: number): void => { total += x; }; const get = (): number => total; add2(3); total *= 2; add2(1); return get() + total; }
export function perPass(n: number): number { const fs: (() => number)[] = []; for (let i = 0; i < 4; i++) fs.push(() => i * n); let s = 0; for (const f of fs) s = s * 3 + f(); return s; }
export function perPassWritten(n: number): number { const fs: (() => number)[] = []; for (let i = 0; i < 6; i++) { fs.push(() => (i += 1) * n); if (i % 2 === 1) i++; } let s = 0; for (const f of fs) s = s * 3 + f() + f(); return s; }
export function param(x: number): number { const bump = (): void => { x += 1; }; bump(); bump(); return x; }
export function recursive(n: number): number { const m = Math.min(Math.abs(n | 0), 10); const fact = (k: number): number => (k <= 1 ? 1 : k * fact(k - 1)); function fib(k: number): number { return k < 2 ? k : fib(k - 1) + fib(k - 2); } return fact(m) + fib(m); }
export function hoisted(n: number): number { const base = n + 1; return helper(2) + helper(3); function helper(x: number): number { return x * base; } }
export function text(s: string): string { const wrap = (t: string): string => `<${t}${s}>`; return wrap('a') + wrap(s); }
export function maybe(x: number): number { const f: ((v: number) => number) | null = x > 1 ? (v) => v + 0.5 : null; return f?.(x) ?? -1; }
export function handlers(x: number): string { let log = ''; const h: Handlers = { score: (n) => n * 2 }; h.onHit?.({ at: 1, tag: 'no' }); if (x > 0) h.onHit = (hit) => { log += `${hit.tag}${hit.at}`; }; h.onHit?.({ at: x, tag: 'yes' }); return log + h.score(x); }
export function nestedDeep(a: number): number { let k = 1; const outer = (b: number) => { const inner = (c: number): number => { k += c; return a + b + c + k; }; return inner(b + 1) + inner(1); }; return outer(2) * 1000 + k; }
export function compose(x: number): number { const c = (f: (v: number) => number, g: (v: number) => number) => (v: number) => g(f(v)); return c((v) => v + 1, (v) => v * 10)(x); }
export function defaults(x: number): number { const f = (a: number, b = 10, c?: number): number => a + b + (c ?? 0.5); return f(x) + f(x, 1) + f(x, 1, 2); }
export function pattern(x: number): number { const f = ({ at, tag }: Hit, [a, b]: [number, number]): number => at + tag.length + a * b; return f({ at: x, tag: 'abc' }, [2, x]); }

export function mapped(xs: number[], k: number): number[] { return xs.map((x) => x * k); }
export function mapIndex(xs: number[]): string[] { return xs.map((x, i) => `${i}:${x > 1 ? 'big' : 'small'}`); }
export function filtered(xs: number[], k: number): number[] { return xs.filter((x) => x > k); }
export function tests(xs: number[], k: number): number { return (xs.some((x) => x === k) ? 1 : 0) + (xs.every((x) => x < 1000) ? 10 : 0) + (xs.find((x) => x > k) ?? -5) * 100 + xs.findIndex((x) => x > k); }
export function truthy(xs: number[], ss: string[]): number { return xs.filter((x) => x).length + ss.filter((s) => s).length * 100 + (ss.some((s) => s.length) ? 0.5 : 0); }
export function reduced(xs: number[], ss: string[]): string { return ss.reduce((a, s, i) => a + i + (s ?? '?'), 'r') + xs.reduce((a, x) => a + x, 0); }
export function each(xs: number[]): number { let s = 0; let n = 0; xs.forEach((x, i) => { s += x * i; n++; }); return s + n; }
export function sorted(xs: number[]): number[] { return xs.filter((x) => !(x !== x)).sort((a, b) => a - b); }
export function sortedDown(xs: number[]): number[] { return xs.filter((x) => x < 1e300).sort((a, b) => b - a); }
export function sortedText(ss: string[], xs: number[]): number { ss.sort(); xs.sort(); return ss.length + xs.length; }
export function sortedHits(hs: Hit[]): Hit[] { return hs.filter((h) => h.at < 1e300).sort((a, b) => a.at - b.at || (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0)); }
export function tags(hs: Hit[], k: number): string { return hs.filter((h) => h.at > k).map((h) => h.tag).reduce((a, t) => a + ',' + t, ''); }
export function chained(xs: number[], k: number): number { let calls = 0; const ys = xs.filter((x) => { calls++; return x > k; }).map((x) => x + 1); return ys.reduce((a, x) => a + x, 0) + calls * 0.25; }
export function byValue(xs: number[], n: number): number[] { const f: (x: number) => number = n > 1 ? (x) => x + n : (x) => x - n; return xs.map(f); }
export function named(xs: number[]): number[] { return xs.map(half); }
function half(x: number): number { return x / 2; }
export function changedWhile(xs: number[]): number { let n = 0; xs.forEach((x, i) => { if (i < 3) xs.push(x * 1); n++; }); return n * 100 + xs.length; }

const listeners: ((n: number) => void)[] = [];
let heard = 0;
export function listen(k: number): number { if (listeners.length < 6) listeners.push((n) => { heard += n * k; }); return listeners.length; }
export function tell(n: number): number { for (const f of listeners) f(n); return heard; }
export function listenNamed(): number { if (listeners.length < 8) listeners.push(hear); return listeners.indexOf(hear); }
function hear(n: number): void { heard -= n; }
export function unlisten(): number { listeners.pop(); return listeners.length; }

class Button { private readonly on: (() => void)[] = []; presses = 0; constructor(readonly step: number) { } hook(f: () => void): this { this.on.push(f); return this; } press(): number { this.on.forEach((f) => f()); return this.presses; } self(): this { return this.hook(() => { this.presses += this.step; }); } }
export function pressed(n: number): number { const b = new Button(n); let k = 0; b.self().hook(() => { k++; }).self(); b.press(); return b.press() * 10 + k; }
export function grid(a: Float32Array, k: number): number { const at = (i: number): number => a[i] ?? k; const put = (i: number, v: number): void => { a[i] = v; }; put(1, k); return at(0) + at(1) + at(99); }
export function keyed(ss: string[]): number { const seen = new Map<string, number>(); ss.forEach((s) => { if (s !== undefined) seen.set(s, (seen.get(s) ?? 0) + 1); }); let m = 0; for (const [, n] of seen) m = Math.max(m, n); return m * 10 + seen.size; }
