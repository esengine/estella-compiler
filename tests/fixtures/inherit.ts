// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/** Classes that extend others: every exported function compiles, and answers as TypeScript does. */

let made = 0;
abstract class Shape {
    readonly id = ++made;
    protected label: string;
    static count = 0;
    constructor(label: string, public scale = 1) { this.label = label; }
    abstract area(): number;
    describe(): string { return `${this.label}:${this.kind}:${this.area() * this.scale}`; }
    get kind(): string { return 'shape'; }
    grow(by: number): void { this.scale += by; }
}
class Circle extends Shape {
    constructor(public r: number) { super('circle'); }
    area(): number { return this.r * this.r * 3; }
    override get kind(): string { return 'round'; }
}
class Box extends Shape {
    corners: number[] = [1, 2, 3, 4];
    constructor(public w: number, public h: number, label?: string) { super(label ?? 'box', 2); this.corners.push(w); }
    area(): number { return this.w * this.h; }
    override grow(by: number, twice?: boolean): void { super.grow(twice ? by * 2 : by); this.w += by; }
}
class Tile extends Box {
    #tag = 'T';
    seen: string | null = null;
    constructor(n: number) { const side = n > 0 ? n : 1; super(side, side, 'tile'); this.seen = `${this.#tag}${this.id > 0}`; }
    override describe(): string { return `[${super.describe()}${this.seen ?? ''}${this.corners.length}]`; }
}
class Plain extends Circle {}

function shape(n: number): Shape { switch (Math.abs(n | 0) % 4) { case 0: return new Circle(n); case 1: return new Box(n, 2); case 2: return new Tile(n); default: return new Plain(3); } }
export function described(n: number): string { let out = ''; for (let i = 0; i < 4; i++) { const s = shape(n + i); s.grow(1); out += `${s.describe()},`; } return out; }
export function areas(n: number): number { const all: Shape[] = [shape(n), shape(n + 1), new Tile(2)]; return all.reduce((t, s) => t + s.area(), 0); }
export function tested(n: number): string { const s = shape(n); return `${s instanceof Shape}${s instanceof Circle}${s instanceof Box}${s instanceof Tile}${s instanceof Plain}`; }
export function narrowed(n: number): number { const s = shape(n); if (s instanceof Tile) { s.corners.push(1); return s.corners.length + s.w; } if (s instanceof Box) { s.grow(1, true); return s.w * s.scale; } if (s instanceof Circle) return s.r; return -1; }
export function maybe(n: number): string { const s: Shape | null = n > 2 ? shape(n) : null; return s?.describe() ?? 'none'; }
export function either(n: number, t: string): string { const s: Tile | Circle | string = n > 5 ? new Tile(n) : n > 0 ? new Circle(n) : t; return typeof s === 'string' ? s : s instanceof Tile ? `t${s.seen ?? ''}` : `c${s.r}`; }
export function asUnknown(n: number): string { const u: unknown = n > 0 ? shape(n) : n; return u instanceof Box ? `box${u.h}` : u instanceof Shape ? 'shape' : typeof u; }

class Node<T> { next: Node<T> | null = null; constructor(public value: T) {} show(f: (v: T) => string): string { return f(this.value) + (this.next?.show(f) ?? ''); } swap(v: T): T { const was = this.value; this.value = v; return was; } }
class NumberNode extends Node<number> { times = 0; override swap(v: number): number { this.times++; return super.swap(v * 2); } }
class NameNode extends Node<string> { constructor(n: string) { super(`<${n}>`); } }
export function nodes(n: number, s: string): string { const a: Node<number> = new NumberNode(n); a.next = new Node(2); const was = a.swap(5); const b = new NameNode(s); b.next = new Node<string>('z'); return `${was}${a.show((v) => `${v};`)}${b.show((v) => v)}${(a as NumberNode).times}${b.swap('q')}${b.value}`; }

/** What the one it extends calls while it is made, it answers before its own fields have a value. */
class Early { log = ''; constructor() { this.log += this.name(); } name(): string { return 'early'; } }
class Late extends Early { extra: string | undefined = 'set'; override name(): string { return `late${this.extra ?? '?'}`; } }
export function order(): string { const l = new Late(); return `${l.log}${l.name()}${new Early().log}`; }

export class Coded extends Error { constructor(readonly code: number, message?: string) { super(message); this.name = 'Coded'; } get twice(): number { return this.code * 2; } }
class Deep extends Coded { readonly path: string[] = []; constructor(at: string) { super(7, `at ${at}`); this.path.push(at, 'end'); } }
class Range2 extends RangeError {}
function fail(n: number, s: string): number {
    if (n > 100) throw new Deep(s);
    if (n > 10) throw new Coded(n, s);
    if (n > 5) throw new Range2('r2');
    if (n < 0) throw new TypeError('type');
    return n;
}
export function caught(n: number, s: string): string {
    try { return `ok${fail(n, s)}`; } catch (e) {
        if (e instanceof Deep) return `deep${e.path.join()}${e.code}${e.message}`;
        if (e instanceof Coded) return `coded${e.twice}${e.name}${e.message}`;
        if (e instanceof RangeError) return `range${e instanceof Range2}${e.message}${e.name}`;
        return e instanceof Error ? `error${e.message}${e instanceof Coded}` : 'else';
    }
}
export function thrown(n: number, s: string): number { return fail(n, s); }
export function errorText(n: number): string { const e: Error = n > 0 ? new Coded(n) : new Range2('low'); return `${e}|${e.message.length}`; }
