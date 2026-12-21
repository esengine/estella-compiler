// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/** Values that hold each other: every exported function compiles, answers as TypeScript does, and leaves nothing alive. */

interface Link { v: number; next: Link | null; prev?: Link }
interface Tree { name: string; kids: Tree[]; up: Tree | null }
interface Expr { op: string; l?: Expr; r?: Expr; n: number }

export function ring(n: number): number { const m = Math.abs(n | 0) % 9 + 1; const first: Link = { v: 0, next: null }; let at = first; for (let i = 1; i < m; i++) { const l: Link = { v: i, next: null, prev: at }; at.next = l; at = l; } at.next = first; first.prev = at; let s = 0; let p: Link | null = first; for (let i = 0; i < m * 2; i++) { s = s * 2 + p!.v; p = p!.next; } return s; }
export function list(n: number): number { const m = Math.abs(n | 0) % 300; let head: Link | null = null; for (let i = 0; i < m; i++) head = { v: i, next: head }; let s = 0; for (let p = head; p; p = p.next) s += p.v; return s; }
export function longList(): number { let head: Link | null = null; for (let i = 0; i < 30000; i++) head = { v: i, next: head }; return head!.v; }
function grow(name: string, depth: number, up: Tree | null): Tree { const t: Tree = { name, kids: [], up }; if (depth > 0) for (let i = 0; i < 2; i++) t.kids.push(grow(name + i, depth - 1, t)); return t; }
function count(t: Tree): number { return t.kids.reduce((s, k) => s + count(k), 1) + (t.up ? 0 : 100); }
export function tree(n: number): number { const t = grow('r', Math.abs(n | 0) % 5, null); const last = t.kids.length > 0 ? t.kids[1]!.kids : t.kids; return count(t) + last.length * 1000; }
let kept: Tree | null = null;
export function keep(n: number): string { const t = grow('k', 2, kept); if (kept) kept.kids.push(t); if (n > 2 || !kept) kept = t.kids[0]!; if (n < -3) kept = null; return kept ? kept.name + kept.kids.length : '-'; }
export function above(): number { let n = 0; for (let t = kept; t; t = t.up) n++; return n; }
export function evaluate(n: number): number { const lit = (v: number): Expr => ({ op: 'n', n: v }); const e: Expr = { op: '+', l: lit(n), r: { op: '*', l: lit(2), r: lit(3), n: 0 }, n: 0 }; const run = (x: Expr): number => (x.op === 'n' ? x.n : x.op === '+' ? run(x.l!) + run(x.r!) : run(x.l!) * run(x.r!)); return run(e); }

class Signal { private readonly on: ((n: number) => void)[] = []; add(f: (n: number) => void): void { this.on.push(f); } send(n: number): void { for (const f of this.on) f(n); } }
class Counter { total = 0; readonly signal = new Signal(); constructor(readonly by: number) { this.signal.add((n) => { this.total += n * this.by; }); } }
export function signals(n: number): number { const c = new Counter(2); c.signal.add((v) => { if (v > 1 && c.total < 50) c.signal.send(v - 1); }); c.signal.send(Math.abs(n | 0) % 5); return c.total; }
class Node2 { readonly kids = new Map<string, Node2>(); parent: Node2 | null = null; constructor(public name: string) {} add(k: Node2): this { this.kids.set(k.name, k); k.parent = this; return this; } path(): string { return this.parent ? this.parent.path() + '/' + this.name : this.name; } }
const root = new Node2('root');
export function paths(s: string, n: number): string { const k = new Node2(s); if (n > 0) root.add(k); else k.add(new Node2('in')).add(root.kids.get(s) ?? new Node2('new')); return k.path() + root.kids.size; }
export function churn(n: number): number { let s = 0; for (let i = 0; i < 60; i++) { const a: Link = { v: i, next: null }; const b: Link = { v: n, next: a }; a.next = b; s += a.next.next!.v; } return s; }
