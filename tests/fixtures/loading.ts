// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/** Module variables the code run as the module loads changes: every exported function compiles, and answers as TypeScript does. */

interface Kind { name: string; cost: number; uses: number }
const kinds = new Map<string, Kind>();
const order: string[] = [];
let next = 1;
function register(name: string, cost: number): number { kinds.set(name, { name, cost: cost * next, uses: 0 }); order.push(name); next++; return next; }

register('stone', 2);
const early = order.length;
register('iron', 5);
const afterIron = register('gold', 7);
if (kinds.size > 2) { for (let i = 0; i < 3; i++) register(`extra${i}`, i); }
next *= 10;

export function cost(name: string): number { const k = kinds.get(name) ?? kinds.get('iron')!; k.uses++; return k.cost + k.uses * 100; }
export function listed(): string { return `${order.join()}|${early}|${afterIron}|${next}`; }
export function added(n: number, s: string): string { register(s, n); return `${order.length}${kinds.size}${next}`; }

const inner = { n: 1, tags: ['a'] };
const outer = [inner];
outer[0]!.n = 5;
outer[0]!.tags.push('b');
export function through(): string { inner.n++; return `${inner.n}${inner.tags.join()}${outer[0]!.n}`; }

const listeners: ((n: number) => number)[] = [];
let heard = 0;
function on(f: (n: number) => number): void { listeners.push(f); }
on((n) => { heard += n; return heard; });
on((n) => n * 2);
export function emit(n: number): number { let s = 0; for (const f of listeners) s += f(n > -1e6 && n < 1e6 ? n : 1); return s; }

/** Read as the module loads, changed only later. */
let total = 3;
const doubled = total * 2;
export function grow(n: number): number { total += n > 0 ? 1 : 2; return total + doubled; }
