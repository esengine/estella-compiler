// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * Arrays of objects in module functions: every function here compiles, and
 * answers as TypeScript does, through the interpreter and as C, with the
 * objects shared as JS shares them and a field of undefined throwing.
 */

export interface P { x: number; y: number }
export interface Q { on: boolean; n: number }

export function sumX(ps: P[]): number {
    let s = 0;
    for (let i = 0; i < ps.length; i++) s += ps[i]!.x;
    return s;
}

export function moveAll(ps: P[], dx: number): number {
    for (let i = 0; i < ps.length; i++) {
        ps[i]!.x += dx;
        ps[i]!.y = ps[i]!.y * 2;
    }
    return ps.length;
}

export function made(n: number): P[] {
    const out: P[] = [];
    for (let i = 0; i < (n | 0) % 9; i++) out.push({ x: i, y: -i });
    return out;
}

/** A name for an element is the element: a write through it is seen through the array. */
export function alias(ps: P[]): number {
    const p = ps[0]!;
    p.x = 5;
    return ps[0]!.x + p.y;
}

export function swap(ps: P[], i: number, j: number): void {
    const a = (i | 0) & 7;
    const b = (j | 0) & 7;
    const t = ps[a]!;
    ps[a] = ps[b]!;
    ps[b] = t;
}

/** One object in two places, then written once. */
export function twice(ps: P[], q: P): number {
    ps.push(q, q);
    q.y = 9;
    return ps[ps.length - 1]!.y + ps[ps.length - 2]!.y;
}

export function popRead(ps: P[]): number {
    const p = ps.pop()!;
    return p.x - p.y;
}

export function find(ps: P[], q: P, from: number): number {
    return ps.indexOf(q, from) + (ps.includes(q) ? 100 : 0);
}

/** includes() of undefined finds a hole; indexOf() finds only an element that is undefined. */
export function holes(ps: P[]): number {
    return (ps.includes(ps[100]!) ? 1 : 0) + ps.indexOf(ps[100]!) * 10;
}

export function filled(ps: P[], q: P, s: number): number {
    ps.fill(q, s);
    q.x = 3;
    return sumX(ps);
}

/** A slice holds the same objects. */
export function sliced(ps: P[], s: number): number {
    const t = ps.slice(s);
    if (t.length > 0) t[0]!.x = 77;
    return t.length;
}

export function first(ps: P[]): P {
    return ps[0]!;
}

export function bump(p: P): void {
    p.x++;
}

export function toggle(qs: Q[]): number {
    let on = 0;
    for (let i = 0; i < qs.length; i++) {
        qs[i]!.on = !qs[i]!.on;
        if (qs[i]!.on) on++;
        qs[i]!.n -= 1;
    }
    return on;
}

export function farWrite(ps: P[]): number {
    ps[(ps.length + 3) | 0] = { x: 1, y: 2 };
    return ps.length;
}

export function shrink(ps: P[], n: number): number {
    const keep = ps[0]!;
    ps.length = (n | 0) & 3;
    return keep.x;
}

export function keyed(ps: P[], q: P): number {
    ps[-1] = q;
    ps[1.5] = { x: 4, y: 4 };
    return ps[-1]!.x + ps[1.5]!.y;
}

export function same(ps: P[]): boolean {
    return ps[0] === ps[1] || ps[2] !== ps[3];
}

function pick(ps: P[]): number {
    ps.push({ x: 100, y: 100 });
    return 0;
}

function grow(ps: P[]): number {
    ps[0] = { x: -1, y: -1 };
    return 1;
}

/** The element and the key are taken before the value, which writes the array. */
export function order(ps: P[]): number {
    ps[pick(ps)]!.x += grow(ps);
    return ps[0]!.x;
}

function tick(ps: P[]): number {
    return ps.push({ x: ps.length, y: 0 });
}

/** Fields evaluated in the order written. */
export function written(ps: P[]): P {
    return { y: tick(ps), x: tick(ps) };
}

/** A throw after a write: the write stays. */
export function late(ps: P[], q: P): number {
    ps.push(q);
    q.x = 1;
    return ps[9]!.x;
}

export function best(ps: P[]): P {
    let b = ps[0]!;
    for (let i = 1; i < ps.length; i++) if (ps[i]!.x > b.x) b = ps[i]!;
    return b;
}

function fx(p: P): number {
    return p.x * 2;
}

/** A callee that throws ends its caller too, letting go of what each holds. */
export function through(ps: P[]): number {
    const copy = ps.slice();
    let s = 0;
    for (let i = 0; i < copy.length; i++) s += fx(copy[i]!);
    return s;
}

export function written2(p: P, v: number): number {
    p.y = v;
    return p.y;
}

function gap(a: P, b: P): number {
    return b.x - a.x;
}

/** Each element held while the next is read: past the end the next is undefined, and throws with one held. */
export function pairs(ps: P[]): number {
    let s = 0;
    for (let i = 0; i < ps.length; i++) s += gap(ps[i]!, ps[i + 1]!);
    return s;
}

/** A local pointed at a new object: the array keeps the old one. */
export function repoint(ps: P[]): number {
    let o: P = ps[0]!;
    o = { x: 9, y: o.y };
    ps.push(o);
    return o.x + ps[0]!.x;
}

/** Objects holding arrays and objects: each is held by reference, as JS holds it. */
export interface Bag { n: number; xs: number[]; pts: P[]; head: P }
export interface Box { p: P }

export function bagSum(b: Bag): number {
    let s = b.n + b.head.x;
    for (let i = 0; i < b.xs.length; i++) s += b.xs[i]!;
    for (let i = 0; i < b.pts.length; i++) s += b.pts[i]!.x;
    return s;
}

export function bagPush(b: Bag, v: number): number {
    b.xs.push(v);
    b.pts.push(b.head);
    b.head.y += 1;
    return b.pts.length + b.xs.length;
}

export function makeBag(n: number): Bag {
    const head = { x: n, y: 0 };
    return { n, xs: [1, 2], pts: [head, head], head };
}

/** The old object comes back; the bag holds the new one. */
export function swapHead(b: Bag, p: P): P {
    const old = b.head;
    b.head = p;
    return old;
}

/** Two bags holding one array see each other's writes. */
export function share(a: Bag, b: Bag): number {
    b.xs = a.xs;
    a.xs.push(7);
    return b.xs.length;
}

export function bagsAll(bs: Bag[]): number {
    let s = 0;
    for (let i = 0; i < bs.length; i++) {
        s += bs[i]!.pts.length;
        if (bs[i]!.pts.length > 0) bs[i]!.pts[0]!.x += 1;
    }
    return s;
}

export function replaceList(b: Bag): number {
    b.pts = b.pts.slice(1);
    b.xs.length = 1;
    return b.pts.length;
}

/** A field given undefined holds it; a field of it then throws. */
export function headFrom(b: Bag, ps: P[]): number {
    b.head = ps[5]!;
    return b.head.x;
}

function step(b: Bag): number {
    b.pts = [{ x: 50, y: 50 }];
    return 0;
}

/** The array, then the key, before the value, which points the field at another array. */
export function nestedOrder(b: Bag): number {
    b.pts[0]!.x = step(b);
    return b.pts[0]!.x;
}

export function boxX(b: Box): number {
    b.p.x *= 2;
    return b.p.x;
}

/** Objects holding strings: counted as the field holds them, joined and compared as JS does. */
export interface Tag { name: string; n: number }
export interface Shelf { title: string; tags: Tag[] }

export function label(t: Tag): string {
    t.name += `#${t.n}`;
    return t.name;
}

export function renameAll(ts: Tag[], to: string): number {
    let k = 0;
    for (let i = 0; i < ts.length; i++) {
        if (ts[i]!.name === to) k++;
        ts[i]!.name = to.slice(0, i + 1);
    }
    return k;
}

export function makeShelf(title: string, n: number): Shelf {
    const tags: Tag[] = [];
    for (let i = 0; i < (n | 0) % 5; i++) tags.push({ name: title + String(i), n: i });
    return { title, tags };
}

export function longest(s: Shelf): string {
    let best = s.title;
    for (let i = 0; i < s.tags.length; i++) if (s.tags[i]!.name.length > best.length) best = s.tags[i]!.name;
    s.title = best;
    return best.charAt(0) + s.title.length;
}

/** The same string in two fields, one of them then joined to: the other keeps it. */
export function twoFields(a: Tag, b: Tag): string {
    b.name = a.name;
    a.name += '!';
    return a.name + '|' + b.name;
}

/** A field of undefined read for its string throws, after the write before it. */
export function tagAt(ts: Tag[], s: Shelf): string {
    s.title = 'seen';
    return ts[7]!.name;
}

/** An element that is not there is undefined, and says so. */
export function firstOr(ps: P[], q: P): P {
    const p = ps[0]!;
    return p === undefined ? q : p !== undefined ? p : q;
}
