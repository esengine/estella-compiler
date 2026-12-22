// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    generate.ts — random programs in the language layer, for fuzz.test.ts.
 *
 * @details Every program ends: each loop is bounded by its own header (a counter
 *          its body never writes, between clamped ends), a `continue` stands
 *          only where it still takes a loop's step, and a call inside a loop
 *          reaches only a function without loops. A string a loop writes is
 *          cut to a bound or grows by a short piece, so none doubles its way
 *          past memory. An array is written at keys below 16 and given lengths
 *          below 16 (JS keeps a far key sparse, this layer does not), and no
 *          loop runs to an array's length, which its body may grow. Objects (`Pt`) are kept in arrays and
 *          locals, shared between them, read and written, and an element that is not there is read for a field
 *          as often as JS would: those calls throw. The same seed gives the same source, so a failure names a
 *          seed that reproduces it.
 */

/** Whether a `try` has a `finally`. */
const kindLast = (r: number): boolean => r < 0.45;

/** mulberry32: the stream every choice draws from. */
function stream(seed: number): () => number {
    let s = seed | 0;
    return () => {
        s = (s + 0x6d2b79f5) | 0;
        let t = Math.imul(s ^ (s >>> 15), s | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Literals as source, the ones JS and C most often disagree on among them. */
const LITERALS = [
    '0', '-0', '1', '-1', '2', '3', '7', '0.5', '-0.5', '1.5', '2.5', '-2.5', '0.49999999999999994',
    '31', '32', '33', '255', '256', '4294967295', '2147483648', '-2147483649', '9007199254740992',
    '1e308', '-1e308', '5e-324', '0.1', '(0 / 0)', '(1 / 0)', '(-1 / 0)', '1000003',
];
const ARITH = ['+', '-', '*', '/', '%'];
const BITS = ['|', '&', '^', '<<', '>>', '>>>'];
const COMPARE = ['<', '<=', '>', '>=', '===', '!=='];
const MATH1 = ['abs', 'floor', 'ceil', 'round', 'trunc', 'sqrt', 'sign', 'fround', 'clz32'];
const MATH2 = ['min', 'max', 'imul'];
/** String literals UTF-16 is hard on: nothing, CJK, a pair, lone halves, digits, repeats to find. */
const TEXTS = ['', 'a', 'ab', 'abc', 'aba', ' ', 'Hello', '0', '-1', '1e21', '3.5', 'é', '世界', '😀', '\uD800', '\uDC00', 'a\uD83D', 'NaN', 'aaaa', 'Straße', 'OΣ', 'Σa', 'İI'];
const TEXT_IN_TEMPLATE = ['', 'x', ' = ', '世', ', ', '😀'];
const ARRAYS = ['Float64Array', 'Float32Array', 'Int32Array', 'Uint32Array', 'Int16Array', 'Uint16Array',
    'Int8Array', 'Uint8Array', 'Uint8ClampedArray'];

type Ret = 'number' | 'string' | 'number[]' | 'Pt' | 'Pt[]';

/** The one shape a generated module keeps in arrays. */
// The function keeps Pt in an array, so the module holds it by reference wherever it appears.
export const SHAPE = 'interface Pt { x: number; y: number; on: boolean }\nfunction ptKeep(ps: Pt[]): Pt[] { return ps; }\n'
    + 'function ptAdd(a: Pt, b: Pt): Pt { return { x: a.x + b.x, y: a.y - b.y, on: a.on && b.on }; }\nfunction ptTurn(a: Pt, k: number): Pt { if (a.on) return { y: a.x * k, x: a.y, on: k > 1 }; return a; }\nfunction ptSum(a: Pt): number { return a.x + a.y * 2; }\n'
    + 'interface Bag { n: number; xs: number[]; pts: Pt[]; head: Pt; tag: string }\n'
    + `class Acc {
    n: number; log: number[] = []; last: Pt | null = null; cb: ((x: number) => number) | null = null; private tag = 'a';
    constructor(n: number, public k = 2) { this.n = n; }
    add(v: number): this { this.n = this.n * this.k + v; if (this.log.length < 8) this.log.push(v); else this.log = [v]; return this; }
    at(i: number): number { return this.log[i]!; }
    get value(): number { return this.n; }
    set value(v: number) { this.n = v; this.k = -this.k; this.tag = this.tag.length > 3 ? 'b' : this.tag + 'c'; }
    hold(p: Pt): number { const was = this.last; this.last = p; return was ? was.x : this.tag.length; }
}
type Fig = { kind: 'c'; r: number; tag?: string } | { kind: 'b'; r: string; xs: number[] } | { kind: 'n'; w: Mix; next: Fig | null };
type Mix = number | string | boolean | null | undefined | number[] | Fig;
function figNum(f: Fig): number { switch (f.kind) { case 'c': return f.r + (f.tag?.length ?? 1); case 'b': return f.r.length + f.xs.length; case 'n': return f.next === null ? mixNum(f.w) : 9; } }
function mixNum(m: Mix): number { if (typeof m === 'number') return m; if (m === null) return -1; if (typeof m === 'string') return m.length; if (Array.isArray(m)) return m.length * 2; return typeof m === 'object' ? m.kind.length + 4 : m ? 1 : m === undefined ? 3 : 0; }
function firstOf<T>(xs: T[], is: (x: T) => boolean, d: T): T { for (const x of xs) if (is(x)) return x; return d; }
function mapOf<T, U>(xs: T[], f: (x: T) => U): U[] { const out: U[] = []; for (const x of xs) out.push(f(x)); return out; }
class Box<T> { was: T | null = null; seen = 0; constructor(public value: T) {} swap(v: T): this { this.was = this.value; this.value = v; this.seen++; return this; } }
function checked(n: number): number { if (n > 1e6) throw new Error('big ' + (n > 1e9 ? 'very' : '')); if (n < -1e6) throw n; return n; }
abstract class Pet { tricks: number[] = []; constructor(readonly n: number, protected name = 'p') { this.tricks.push(n); } abstract speak(k: number): number; get loud(): number { return this.name.length; } }
class Cat extends Pet { lives = 9; constructor(n: number) { super(n, 'cat'); } speak(k: number): number { this.lives--; return this.lives + (k > 0 ? k : 0); } }
class Dog extends Pet { constructor(n: number, name?: string) { super(n > 0 ? n : 1, name); } speak(k: number, twice?: boolean): number { return this.tricks.length + (twice ? 2 : 1) * (k < 1e6 && k > -1e6 ? k : 1); } override get loud(): number { return super.loud * 10; } }
class Pup extends Dog { toy: string | null = null; constructor(n: number) { super(n, 'pup'); if (n > 2) this.toy = 'ball'; } override speak(k: number): number { return super.speak(k, true) + (this.toy?.length ?? 0.5); } }
function pet(n: number): Pet { return n > 100 ? new Pup(n) : n > 0 ? new Dog(n) : new Cat(n); }
const tags = new WeakMap<Pet, { hits: number; last: Pet }>();
const recent: Pet[] = [];
function tagged(p: Pet): number { recent.push(p); if (recent.length > 3) recent.shift(); let t = 0; for (const q of recent) { const was = tags.get(q); if (was) was.hits++; else tags.set(q, { hits: 1, last: recent[0]! }); t += tags.get(q)!.hits; } return t; }
class Ledger { total = 0; note(n: number): number { this.total += n > -1e6 && n < 1e6 ? 1 : 2; return this.total; } }
const ledger = new Ledger();
ledger.note(5);
for (let i = 0; i < 3; i++) recent.push(pet(i * 60));
class Coded extends Error { constructor(readonly code: number, m?: string) { super(m); } }
function caughtCode(n: number): number { try { if (n > 0) throw new Coded(n > 9 ? 9 : 3, 'c'); if (n < -50) throw new RangeError('low'); return 0; } catch (e) { return e instanceof Coded ? e.code + e.message.length : e instanceof RangeError ? 100 : -1; } }
class Keep { all: unknown[] = []; by: Record<string, unknown> = {}; put(v: unknown): this { this.by['k' + this.all.length] = v; this.all.push(v); return this; } total(): number { let t = 0; for (const v of this.all) t += gauge(v); for (const k in this.by) t += this.by[k] === this.all[0] ? 1 : 0; return t; } }
function gauge(v: unknown): number { if (typeof v === 'number') return v > -1e6 && v < 1e6 ? v : 1; if (typeof v === 'string') return v.length; if (v === null || v === undefined) return v === null ? 2 : 3; if (typeof v === 'boolean') return v ? 4 : 5; if (typeof v === 'function') return 6; if (v instanceof Keep) return v.all.length + 10; return Array.isArray(v) ? 7 : 8; }
enum Tone { Low, Mid = 4, High = Mid * 2 }
enum Word { A = 'a', B = 'bb' }
interface Opts { readonly k?: number; readonly s?: string; readonly p?: Pt }
function opted(n: number, o: Opts = {}): number { return n * (o.k ?? 2) + (o.s?.length ?? 1) + (o.p ? o.p.x : 0); }
interface Runner { readonly n: number; run(x: number): number; end?(): void }
function ran(r: Runner, x: number): number { const y = r.run(x) + r.n; r.end?.(); return y; }
const TONES: Record<Tone, number> = { [Tone.Low]: 0.5, [Tone.Mid]: 7, [Tone.High]: -3 };
function toned(t: Tone): number { let v: number; switch (t) { case Tone.Low: v = 1; break; case Tone.Mid: v = t; break; case Tone.High: v = -t; break; } return v; }
function safe<T>(f: () => T, d: T): T { try { return f(); } catch { return d; } }
function mixText(m: Mix): string { switch (typeof m) { case 'number': case 'string': return ('' + m).slice(0, 20); case 'boolean': return m ? 'T' : 'F'; default: return typeof m; } }`;

interface Fn {
    readonly name: string;
    /** 'number', 'string', 'number[]', 'Pt', 'Pt[]', or a typed array's constructor. */
    readonly params: readonly string[];
    readonly ret: Ret;
    readonly loops: boolean;
}

interface Scope {
    /** Numbers an expression may read. */
    readonly reads: string[];
    /** Locals a statement may write: never a loop's own counter. */
    readonly writes: string[];
    /** Loop counters in scope, innermost last: the indices worth trying. */
    readonly counters: string[];
    readonly arrays: string[];
    /** Strings an expression may read, and the string locals a statement may write. */
    readonly texts: string[];
    readonly textWrites: string[];
    /** Arrays of numbers an expression may read, and the array locals a statement may point elsewhere. */
    readonly lists: string[];
    readonly listWrites: string[];
    /** Arrays of objects, and objects, an expression may read; and the locals of each a statement may point elsewhere. */
    readonly objs: string[];
    readonly objWrites: string[];
    readonly items: string[];
    readonly itemWrites: string[];
    /** Objects holding arrays and an object (`Bag`), and the locals of them a statement may point elsewhere. */
    readonly bags: string[];
    readonly bagWrites: string[];
    /** Arrays of strings: an element read may be undefined, which joins as "undefined" and throws for its methods. */
    readonly words: string[];
    /** Sets and Maps of numbers, and the ones a for…of is walking now, which nothing adds to (it would never end). */
    readonly sets: string[];
    readonly maps: string[];
    readonly walking: string[];
    /** Numbers that may be undefined or null, and objects that may be, in scope: only asked of, or asserted. */
    readonly nils: string[];
    readonly nilPts: string[];
    /** Values of several types, and objects of several, whose fields only a test tells. */
    readonly mixes: string[];
    readonly figs: string[];
    /** Objects used as tables, of numbers, and of arrays of numbers. */
    readonly tables: string[];
    readonly shelves: string[];
    /** Arrays of arrays, of booleans, and of what may be nothing; and Maps of Sets. */
    readonly rows: string[];
    readonly marks: string[];
    readonly gaps: string[];
    readonly nests: string[];
    /** 'for' where a `continue` takes the step; 'while' where it would skip it; null outside loops. */
    readonly loop: 'for' | 'while' | null;
    readonly depth: number;
}

class Generator {
    private next = 0;
    private readonly fns: Fn[] = [];
    private hasLoop = false;
    /** Whether this program writes string code at all: half do, so the number fuzz keeps its share. */
    private readonly strings: boolean;
    /** Whether it writes arrays of numbers: a share of programs, apart from strings. */
    private readonly arrays: boolean;
    /** Whether it keeps objects in arrays. */
    private readonly objects: boolean;
    /** What the function being written returns. */
    private ret: Ret = 'number';

    /** An array-of-objects expression. */
    objList(sc: Scope, depth: number, receiver = false): string {
        const roll = this.r();
        if (sc.objs.length > 0 && (depth >= 2 || roll < 0.5)) return this.pick(sc.objs);
        if (depth >= 2 || roll < 0.7 || sc.objs.length === 0) {
            // `[]` with nothing to say its type is an array of numbers to TypeScript: never a receiver.
            const n = (receiver ? 1 : 0) + Math.floor(this.r() * (receiver ? 3 : 4));
            return `[${Array.from({ length: n }, () => this.item(sc, depth + 1)).join(', ')}]`;
        }
        if (roll < 0.85) return `${this.pick(sc.objs)}.slice(${this.chance(0.5) ? this.index(sc) : ''})`;
        return `${this.pick(sc.objs)}.fill(${this.item(sc, depth + 1)}, ${this.index(sc)})`;
    }

    /** An object expression: an element (which may not be there), a local, a new one. */
    item(sc: Scope, depth: number): string {
        if (depth < 2 && this.chance(0.18)) return this.chance(0.6) ? `ptAdd(${this.item(sc, depth + 1)}, ${this.item(sc, depth + 1)})` : `ptTurn(${this.item(sc, depth + 1)}, ${this.known(sc, depth + 1)})`;
        const roll = this.r();
        if (sc.items.length > 0 && (depth >= 2 || roll < 0.35)) return this.pick(sc.items);
        if (sc.objs.length > 0 && roll < 0.7) return `${this.pick(sc.objs)}[${this.index(sc)}]!`;
        if (sc.objs.length > 0 && roll < 0.75) return `${this.pick(sc.objs)}.pop()!`;
        const callable = this.fns.filter((f) => f.ret === 'Pt' && !(sc.loop && f.loops));
        if (callable.length > 0 && depth < 2 && roll < 0.8) return this.call(sc, this.pick(callable), depth);
        return `{ ${this.chance(0.5) ? `x: ${this.expr(sc, depth + 1)}, y: ${this.expr(sc, depth + 1)}` : `y: ${this.expr(sc, depth + 1)}, x: ${this.expr(sc, depth + 1)}`}, on: ${this.cond(sc, depth + 1)} }`;
    }

    /** A bag in scope: its arrays and object are read and written as any other, through it. */
    private holdBag(sc: Scope, b: string): void {
        sc.bags.push(b);
        sc.lists.push(`${b}.xs`);
        sc.objs.push(`${b}.pts`);
        sc.items.push(`${b}.head`);
        sc.texts.push(`${b}.tag`);
    }

    /** A bag expression: one in scope, or a new one. */
    bag(sc: Scope, depth: number): string {
        if (sc.bags.length > 0 && (depth >= 2 || this.chance(0.6))) return this.pick(sc.bags);
        return `{ n: ${this.expr(sc, depth + 1)}, xs: ${this.list(sc, Math.max(depth + 1, 2))}, pts: ${this.objList(sc, Math.max(depth + 1, 2))}, head: ${this.item(sc, Math.max(depth + 1, 2))}, tag: ${this.text(sc, 2)} }`;
    }

    /** A number objects answer. */
    private objNumber(sc: Scope, depth: number): string {
        if (sc.bags.length > 0 && this.chance(0.15)) return `${this.pick(sc.bags)}.n`;
        switch (this.pick(['field', 'field', 'field', 'length', 'indexOf', 'push'])) {
            case 'field': return `${this.item(sc, depth + 1)}.${this.pick(['x', 'y'])}`;
            case 'length': return `${this.objList(sc, depth + 1, true)}.length`;
            case 'indexOf': return `${this.objList(sc, depth + 1, true)}.indexOf(${this.item(sc, depth + 1)})`;
            default: return sc.objs.length > 0 ? `${this.pick(sc.objs)}.push(${this.item(sc, depth + 1)})` : '0';
        }
    }

    /** An object of a statement's own, given another of itself a few times, and now and then one something else holds. */
    private ownStmt(sc: Scope): string[] {
        const o = this.fresh('o'), i = this.fresh('i'), w = this.pick(sc.writes);
        const small = (): string => `{ x: ${this.known(sc, 2)}, y: ${this.pick(['1', `${o}.x`, this.known(sc, 2)])}, on: ${this.pick(['true', `!${o}.on`, this.cond(sc, 2)])} }`;
        const first = `{ x: ${this.known(sc, 1)}, y: ${this.known(sc, 1)}, on: ${this.cond(sc, 2)} }`;
        const next = this.pick([`ptAdd(${o}, ${small()})`, `ptTurn(${o}, ${this.known(sc, 2)})`, `ptAdd(ptTurn(${o}, 2), ${o})`, `{ x: ${o}.y, y: ${o}.x, on: ${o}.on }`, small(), this.item(sc, 1)]);
        const also = this.pick([`${o}.x += ${this.known(sc, 2)};`, `${w} += ptSum(${o});`, `${w} += ptSum(ptAdd(${o}, ${this.item(sc, 2)}));`, `if (${this.cond(sc, 2)}) ${o}.on = !${o}.on;`, `const was = ${o}; ${o} = ptAdd(${o}, was); ${w} += was === ${o} ? 1 : was.x;`,
            ...(sc.objs.length > 0 && !sc.loop ? [`${this.pick(sc.objs)}.push(${o});`] : [])]);
        this.hasLoop = true;
        return [`let ${o}: Pt = ${first};`, ...(sc.depth < 2 ? [`for (let ${i} = 0; ${i} < 3; ${i}++) { ${o} = ${next}; ${also} }`] : [`${o} = ${next};`, `{ ${also} }`]), `${w} += ${o}.x + (${o}.on ? ${o}.y : 1);`];
    }

    private objStmt(sc: Scope): string[] {
        if (sc.objs.length === 0 || this.chance(0.15)) {
            const l = this.fresh('O');
            const line = `let ${l}: Pt[] = ${this.objList(sc, 0)};`;
            sc.objs.push(l);
            sc.objWrites.push(l);
            return [line];
        }
        if (this.chance(0.08)) {
            const b = this.fresh('B');
            const line = `let ${b}: Bag = ${this.bag(sc, 1)};`;
            this.holdBag(sc, b);
            sc.bagWrites.push(b);
            return [line];
        }
        if (sc.bags.length > 0 && this.chance(0.25)) {
            const b = this.pick(sc.bags);
            switch (this.pick(['head', 'pts', 'xs', 'n', 'tag', 'repoint'])) {
                // In a loop a tag grows by a short piece or is cut, as a string local is.
                case 'tag': return [sc.loop ? (this.chance(0.5) ? `${b}.tag += ${this.lit()};` : `${b}.tag = ${this.text(sc, 1)}.slice(0, 12);`)
                    : `${b}.tag ${this.pick(['=', '+='])} ${this.text(sc, 1)};`];
                case 'head': return [`${b}.head = ${this.item(sc, 1)};`];
                case 'pts': return [`${b}.pts = ${sc.loop ? `${this.objList(sc, 1, true)}.slice(0, 16)` : this.objList(sc, 1)};`];
                case 'xs': return [`${b}.xs = ${sc.loop ? `${this.list(sc, 1, true)}.slice(0, 16)` : this.list(sc, 1)};`];
                case 'n': return [`${b}.n ${this.pick(['=', '+='])} ${this.expr(sc, 1)};`];
                default: return sc.bagWrites.length > 0 ? [`${this.pick(sc.bagWrites)} = ${this.bag(sc, 1)};`] : [`${b}.n++;`];
            }
        }
        if (this.chance(0.15)) {
            const o = this.fresh('o');
            const line = `let ${o}: Pt = ${this.item(sc, 0)};`;
            sc.items.push(o);
            sc.itemWrites.push(o);
            return [line];
        }
        if (sc.writes.length > 0 && this.chance(0.4)) return this.ownStmt(sc);
        const l = this.pick(sc.objs);
        switch (this.pick(['field', 'field', 'compound', 'flag', 'set', 'push', 'pop', 'length', 'fill', 'repoint', 'swap'])) {
            case 'field': return [`(${this.item(sc, 1)}).${this.pick(['x', 'y'])} = ${this.expr(sc, 0)};`];
            case 'compound': return [`(${this.item(sc, 1)}).${this.pick(['x', 'y'])} ${this.pick(['+=', '-=', '*='])} ${this.expr(sc, 0)};`];
            case 'flag': return [`(${this.item(sc, 1)}).on = ${this.cond(sc, 0)};`];
            case 'set': return [`${l}[${this.key(sc)}] = ${this.item(sc, 0)};`];
            case 'push': return [`${l}.push(${Array.from({ length: 1 + Math.floor(this.r() * 2) }, () => this.item(sc, 1)).join(', ')});`];
            case 'pop': return [`${l}.pop();`];
            case 'length': return [`${l}.length = ((${this.expr(sc, 1)}) | 0) & 15;`];
            case 'fill': return [`${l}.fill(${this.item(sc, 1)}${this.chance(0.5) ? `, ${this.index(sc)}` : ''});`];
            case 'swap': {
                if (sc.itemWrites.length === 0) return [`${l}.pop();`];
                return [`${this.pick(sc.itemWrites)} = ${this.item(sc, 0)};`];
            }
            default: {
                if (sc.objWrites.length === 0) return [`${l}.pop();`];
                const w = this.pick(sc.objWrites);
                return [`${w} = ${sc.loop ? `${this.objList(sc, 1, true)}.slice(0, 16)` : this.objList(sc, 0)};`];
            }
        }
    }

    /** A key an array is written at: below 16, now and then below 0 (kept beside the elements). */
    private key(sc: Scope): string {
        return this.chance(0.7) ? `((${this.index(sc)}) | 0) % 16` : this.pick(['0', '1', '3', '-1', '1.5', '15']);
    }

    /**
     * An array-of-numbers expression. As a receiver, never `[]`: with nothing to say its type is an array of
     * numbers, TypeScript types it never[], and what it answers (an element, a popped one) never, which no
     * program means and the layer takes for no number.
     */
    list(sc: Scope, depth: number, receiver = false): string {
        const roll = this.r();
        if (sc.lists.length > 0 && (depth >= 2 || roll < 0.45)) return this.pick(sc.lists);
        if (depth >= 2 || roll < 0.65) {
            const n = (receiver ? 1 : 0) + Math.floor(this.r() * (receiver ? 3 : 4));
            return `[${Array.from({ length: n }, () => this.expr(sc, depth + 1)).join(', ')}]`;
        }
        if (roll < 0.8 && sc.lists.length > 0) {
            const l = this.pick(sc.lists);
            const k = Math.floor(this.r() * 3);
            return `${l}.slice(${Array.from({ length: k }, () => this.index(sc)).join(', ')})`;
        }
        if (roll < 0.88 && sc.lists.length > 0) return `${this.pick(sc.lists)}.fill(${this.expr(sc, depth + 1)}, ${this.index(sc)})`;
        const callable = this.fns.filter((f) => f.ret === 'number[]' && !(sc.loop && f.loops));
        if (callable.length > 0) return this.call(sc, this.pick(callable), depth);
        return `[${this.expr(sc, depth + 1)}]`;
    }

    /** A number an array answers. */
    private listNumber(sc: Scope, depth: number): string {
        const l = sc.lists.length > 0 ? this.pick(sc.lists) : this.list(sc, depth + 1, true);
        switch (this.pick(['length', 'get', 'get', 'getInt', 'indexOf', 'push', 'pop'])) {
            case 'length': return `${l}.length`;
            case 'get': return `${l}[${this.index(sc)}]!`;
            case 'getInt': return `(${l}[${this.index(sc)}]! | 0)`;
            case 'indexOf': return this.chance(0.5) ? `${l}.indexOf(${this.expr(sc, depth + 1)})` : `${l}.indexOf(${this.expr(sc, depth + 1)}, ${this.index(sc)})`;
            case 'push': return sc.lists.length > 0 ? `${l}.push(${this.expr(sc, depth + 1)})` : `${l}.length`;
            default: return `(${l}.pop()! | 0)`;
        }
    }


    private lit(): string {
        return JSON.stringify(this.pick(TEXTS));
    }

    /** A string expression. */
    text(sc: Scope, depth: number): string {
        if (this.forms && depth < 3 && this.chance(0.25)) return this.formText(sc, depth);
        const roll = this.r();
        if (sc.words.length > 0 && roll < 0.12) return `${this.pick(sc.words)}[${this.index(sc)}]!`;
        if (depth >= 3 || roll < 0.3) return sc.texts.length > 0 && this.chance(0.6) ? this.pick(sc.texts) : this.lit();
        if (roll < 0.42) return `(${this.text(sc, depth + 1)} + ${this.text(sc, depth + 1)})`;
        if (roll < 0.5) {
            return this.chance(0.5) ? `(${this.text(sc, depth + 1)} + ${this.expr(sc, depth + 1)})`
                : `(${this.expr(sc, depth + 1)} + ${this.text(sc, depth + 1)})`;
        }
        if (roll < 0.56) {
            const parts = Array.from({ length: 1 + Math.floor(this.r() * 3) }, () => this.pick(TEXT_IN_TEMPLATE)
                + `\${${this.chance(0.5) ? this.text(sc, depth + 1) : this.expr(sc, depth + 1)}}`);
            return `\`${parts.join('')}${this.pick(TEXT_IN_TEMPLATE)}\``;
        }
        if (roll < 0.68) {
            const m = this.pick(['slice', 'slice', 'substring', 'charAt']);
            const t = this.text(sc, depth + 1);
            if (m === 'charAt') return `${t}.charAt(${this.index(sc)})`;
            return this.chance(0.3) ? `${t}.${m}(${this.index(sc)})` : `${t}.${m}(${this.index(sc)}, ${this.index(sc)})`;
        }
        if (roll < 0.72) return `${this.text(sc, depth + 1)}.${this.pick(['toUpperCase', 'toLowerCase'])}()`;
        if (roll < 0.76) return `String(${this.expr(sc, depth + 1)})`;
        if (roll < 0.8) {
            const n = Math.floor(this.r() * 3);
            return `String.fromCharCode(${Array.from({ length: n }, () => this.expr(sc, depth + 1)).join(', ')})`;
        }
        if (roll < 0.86) return `(${this.cond(sc, depth + 1)} ? ${this.text(sc, depth + 1)} : ${this.text(sc, depth + 1)})`;
        const callable = this.fns.filter((f) => f.ret === 'string' && !(sc.loop && f.loops));
        if (callable.length > 0) return this.call(sc, this.pick(callable), depth);
        return `(${this.text(sc, depth + 1)} + ${this.text(sc, depth + 1)})`;
    }

    /** A number a string answers. */
    private textNumber(sc: Scope, depth: number): string {
        if (sc.words.length > 0 && this.chance(0.25)) {
            const w = this.pick(sc.words);
            return this.pick([`${w}.length`, `${w}.indexOf(${this.text(sc, depth + 1)})`, `${w}.push(${this.text(sc, depth + 1)})`]);
        }
        const t = this.text(sc, depth + 1);
        switch (this.pick(['length', 'length', 'charCodeAt', 'indexOf', 'lastIndexOf'])) {
            case 'length': return `${t}.length`;
            case 'charCodeAt': return `${t}.charCodeAt(${this.index(sc)})`;
            default: {
                const m = this.chance(0.5) ? 'indexOf' : 'lastIndexOf';
                return this.chance(0.6) ? `${t}.${m}(${this.text(sc, depth + 1)})` : `${t}.${m}(${this.text(sc, depth + 1)}, ${this.index(sc)})`;
            }
        }
    }

    /** A boolean a string answers. */
    private textCond(sc: Scope, depth: number): string {
        if (this.chance(0.5)) {
            const op = this.pick(COMPARE);
            const l = this.text(sc, depth + 1);
            const r = this.text(sc, depth + 1);
            if (op === '<') return `(${r} > ${l})`;
            if (op === '<=') return `(${r} >= ${l})`;
            return `(${l} ${op} ${r})`;
        }
        const m = this.pick(['includes', 'startsWith', 'endsWith']);
        const t = this.text(sc, depth + 1);
        return this.chance(0.6) ? `${t}.${m}(${this.text(sc, depth + 1)})` : `${t}.${m}(${this.text(sc, depth + 1)}, ${this.index(sc)})`;
    }

    /**
     * Whether it writes Sets and Maps: decided from a stream of its own, so a program without them draws from `r`
     * exactly what it drew before they existed, and every seed that was a program before is the same program.
     */
    constructor(private readonly r: () => number, private readonly collections = false, private readonly nothing = false,
        /** What the program's module variables are named after, or null where it has none and uses no class. */
        private readonly module: string | null = null, private readonly several = false, private readonly keyed = false, private readonly deep = false, private readonly risky = false,
        /** Whether it writes the forms of tests/fixtures/forms.ts. */
        private readonly forms = false) {
        this.strings = r() < 0.5;
        this.arrays = r() < 0.4;
        this.objects = r() < 0.35;
    }

    private pick<T>(xs: readonly T[]): T {
        return xs[Math.floor(this.r() * xs.length)]!;
    }

    private chance(p: number): boolean {
        return this.r() < p;
    }

    private fresh(prefix: string): string {
        return `${prefix}${this.next++}`;
    }

    private index(sc: Scope): string {
        const roll = this.r();
        if (sc.counters.length > 0 && roll < 0.55) {
            const c = this.pick(sc.counters);
            const off = this.pick([0, 0, 0, 1, -1, 2]);
            return off === 0 ? c : off > 0 ? `${c} + ${off}` : `${c} - ${-off}`;
        }
        if (roll < 0.75) return this.pick(['0', '1', '2', '3', '7', '-1', '0.5', '-0']);
        if (roll < 0.9 && sc.reads.length > 0) return `(${this.pick(sc.reads)} | 0) % 9`;
        return this.expr(sc, 1);
    }

    expr(sc: Scope, depth: number): string {
        const roll = this.r();
        if (depth >= 3 || roll < 0.25) {
            if (sc.reads.length > 0 && this.chance(0.6)) return this.pick(sc.reads);
            return this.pick(LITERALS);
        }
        if (roll < 0.45) return `(${this.expr(sc, depth + 1)} ${this.pick(ARITH)} ${this.expr(sc, depth + 1)})`;
        if (roll < 0.55) {
            // `a << ((b > (c)) ...)` reads to TypeScript as a call `a<...>(c)`;
            // a unary + (the same number) after `<<` keeps it a shift.
            const op = this.pick(BITS);
            return `(${this.expr(sc, depth + 1)} ${op} ${op === '<<' ? '+' : ''}${this.expr(sc, depth + 1)})`;
        }
        if (roll < 0.62) return `Math.${this.pick(MATH1)}(${this.expr(sc, depth + 1)})`;
        if (roll < 0.68) return `Math.${this.pick(MATH2)}(${this.expr(sc, depth + 1)}, ${this.expr(sc, depth + 1)})`;
        if (roll < 0.72) return `(${this.cond(sc, depth + 1)} ? ${this.expr(sc, depth + 1)} : ${this.expr(sc, depth + 1)})`;
        if (roll < 0.75) return `(${this.pick(['-', '~'])}(${this.expr(sc, depth + 1)}))`;
        if (this.several && this.chance(0.2)) return this.mixNumber(sc, depth);
        if (this.keyed && this.chance(0.2)) return this.tableNumber(sc, depth);
        if (this.deep && this.chance(0.2)) return this.deepNumber(sc, depth);
        if (this.risky && this.chance(0.12)) return this.genericNumber(sc, depth);
        if (this.forms && this.chance(0.2)) return this.formNumber(sc, depth);
        if (this.module && depth < 3 && this.chance(0.1)) return this.viaFunction(sc, depth);
        if (this.module && this.chance(0.15)) return this.stateNumber(sc, depth);
        if (this.nothing && this.chance(0.2)) return this.nilNumber(sc, depth);
        if (this.collections && (sc.sets.length > 0 || sc.maps.length > 0) && this.chance(0.15)) return this.collNumber(sc, depth);
        if (this.strings && roll < 0.8) return this.textNumber(sc, depth);
        if (this.arrays && roll < 0.86 && this.chance(0.5)) return this.listNumber(sc, depth);
        if (this.objects && roll < 0.86 && this.chance(0.6)) return this.objNumber(sc, depth);
        if (roll < 0.88 && sc.arrays.length > 0) {
            const a = this.pick(sc.arrays);
            return this.chance(0.2) ? `${a}.length` : `${a}[${this.index(sc)}]`;
        }
        const callable = this.fns.filter((f) => f.ret === 'number' && !(sc.loop && f.loops));
        if (callable.length > 0 && this.chance(0.5)) return this.call(sc, this.pick(callable), depth);
        return `(${this.expr(sc, depth + 1)} ${this.pick(ARITH)} ${this.expr(sc, depth + 1)})`;
    }

    private call(sc: Scope, f: Fn, depth: number): string {
        const args = f.params.map((t) => {
            if (t === 'number') return this.expr(sc, depth + 1);
            if (t === 'string') return this.text(sc, depth + 1);
            if (t === 'number[]') return this.list(sc, depth + 1);
            if (t === 'Pt[]') return this.objList(sc, depth + 1);
            if (t === 'Pt') return this.item(sc, depth + 1);
            if (t === 'Bag') return this.bag(sc, depth + 1);
            if (t === 'string[]') return sc.words.length > 0 ? this.pick(sc.words) : `[${this.text(sc, depth + 1)}]`;
            const same = sc.arrays.filter((a) => this.arrayTypes.get(a) === t);
            return same.length > 0 ? this.pick(same) : null;
        });
        if (args.some((a) => a === null)) {
            return f.ret === 'string' ? this.lit() : f.ret === 'number[]' ? '[1]' : f.ret === 'Pt[]' ? '[]'
                : f.ret === 'Pt' ? '{ x: 1, y: 2, on: true }' : this.pick(LITERALS);
        }
        return `${f.name}(${args.join(', ')})`;
    }

    private readonly arrayTypes = new Map<string, string>();

    cond(sc: Scope, depth: number): string {
        const roll = this.r();
        if (depth < 3 && roll < 0.15) return `(${this.cond(sc, depth + 1)} ${this.pick(['&&', '||'])} ${this.cond(sc, depth + 1)})`;
        if (depth < 3 && roll < 0.2) return `!(${this.cond(sc, depth + 1)})`;
        if (this.strings && roll < 0.32) return this.textCond(sc, depth);
        if (this.objects && roll < 0.36 && sc.objs.length > 0) {
            const k = this.r();
            if (k < 0.4) return `${this.item(sc, depth + 1)}.on`;
            if (k < 0.7) return `(${this.item(sc, depth + 1)} ${this.pick(['===', '!=='])} ${this.item(sc, depth + 1)})`;
            return `${this.pick(sc.objs)}.includes(${this.item(sc, depth + 1)})`;
        }
        if (this.arrays && roll < 0.38 && sc.lists.length > 0) {
            const l = this.pick(sc.lists);
            return this.chance(0.6) ? `${l}.includes(${this.expr(sc, depth + 1)})` : `${l}.includes(${this.expr(sc, depth + 1)}, ${this.index(sc)})`;
        }
        // `a < (b > c) ...` can read to TypeScript as a call with type arguments;
        // `<` is written as the mirrored `>`, which compares the same way, NaN included.
        const op = this.pick(COMPARE);
        const l = this.expr(sc, depth + 1);
        const r = this.expr(sc, depth + 1);
        if (op === '<') return `(${r} > ${l})`;
        if (op === '<=') return `(${r} >= ${l})`;
        return `(${l} ${op} ${r})`;
    }

    block(sc: Scope, n: number): string[] {
        const out: string[] = [];
        const inner: Scope = { ...sc, arrays: [...sc.arrays], reads: [...sc.reads], writes: [...sc.writes], texts: [...sc.texts], textWrites: [...sc.textWrites],
            lists: [...sc.lists], listWrites: [...sc.listWrites],
            objs: [...sc.objs], objWrites: [...sc.objWrites], items: [...sc.items], itemWrites: [...sc.itemWrites],
            bags: [...sc.bags], bagWrites: [...sc.bagWrites], words: [...sc.words], sets: [...sc.sets], maps: [...sc.maps], nils: [...sc.nils], nilPts: [...sc.nilPts], mixes: [...sc.mixes], figs: [...sc.figs], tables: [...sc.tables], shelves: [...sc.shelves], rows: [...sc.rows], marks: [...sc.marks], gaps: [...sc.gaps], nests: [...sc.nests] };
        for (let k = 0; k < n; k++) out.push(...this.stmt(inner));
        return out;
    }

    private stmt(sc: Scope): string[] {
        if (this.several && this.chance(0.3)) return this.mixStmt(sc);
        if (this.keyed && this.chance(0.3)) return this.tableStmt(sc);
        if (this.deep && this.chance(0.3)) return this.deepStmt(sc);
        if (this.risky && this.chance(0.25)) return this.riskyStmt(sc);
        if (this.forms && this.chance(0.3)) return this.formStmt(sc);
        if (this.module && this.chance(0.2)) return this.functionStmt(sc);
        if (this.module && this.chance(0.3)) return this.stateStmt(sc);
        if (this.nothing && this.chance(0.3)) return this.nilStmt(sc);
        if (this.collections && this.chance(0.3)) return this.collStmt(sc);
        if (this.strings && this.chance(0.25)) return this.textStmt(sc);
        if (this.arrays && this.chance(0.3)) return this.listStmt(sc);
        if (this.objects && this.chance(0.3)) return this.objStmt(sc);
        const roll = this.r();
        if (roll < 0.2 || sc.writes.length === 0) {
            const v = this.fresh('v');
            const line = `let ${v} = ${this.expr(sc, 0)};`;
            sc.reads.push(v);
            sc.writes.push(v);
            return [line];
        }
        if (roll < 0.4) {
            const v = this.pick(sc.writes);
            const op = this.pick(['=', '=', '+=', '-=', '*=', '|=', '^=', '>>>=', '%=']);
            return [`${v} ${op} ${this.module && v.startsWith(this.module) ? this.known(sc, 0) : this.expr(sc, 0)};`];
        }
        if (roll < 0.45) return [`${this.pick(sc.writes)}${this.pick(['++', '--'])};`];
        if (roll < 0.55 && sc.arrays.length > 0) {
            if (sc.depth < 2 && this.chance(0.4)) return this.strided(sc);
            const a = this.pick(sc.arrays);
            return [`${a}[${this.index(sc)}] ${this.pick(['=', '=', '+=', '*='])} ${this.expr(sc, 0)};`];
        }
        if (roll < 0.68 && sc.depth < 3) {
            const then = this.block({ ...sc, depth: sc.depth + 1 }, 1 + Math.floor(this.r() * 2));
            const otherwise = this.chance(0.4) ? this.block({ ...sc, depth: sc.depth + 1 }, 1) : null;
            return [`if (${this.cond(sc, 0)}) {`, ...then.map((l) => `    ${l}`),
                ...(otherwise ? ['} else {', ...otherwise.map((l) => `    ${l}`)] : []), '}'];
        }
        if (roll < 0.72 && sc.loop) {
            const exit = sc.loop === 'for' && this.chance(0.5) ? 'continue' : 'break';
            return [`if (${this.cond(sc, 0)}) ${exit};`];
        }
        if (roll < 0.75) return [`if (${this.cond(sc, 0)}) return ${this.answer(sc)};`];
        if (roll < 0.9 && sc.depth < 2 && sc.counters.length < 2) return this.loop(sc);
        return [`${this.pick(sc.writes)} = ${this.module ? this.known(sc, 0) : this.expr(sc, 0)};`];
    }

    /** A loop of a few passes over arrays by a step, from a place it does not change: whole or not, in the array or past it. */
    private strided(sc: Scope): string[] {
        this.hasLoop = true;
        const m = this.fresh('m'), i = this.fresh('i'), o = this.fresh('o'), at = this.fresh('at');
        const [a, b] = [this.pick(sc.arrays), this.pick(sc.arrays)];
        const whole = (): string => this.pick(['0', '1', '2', '3', '-1']);
        const from = this.pick([`((${this.expr(sc, 1)}) | 0) % 4`, `((${this.expr(sc, 1)}) & 3) * 2`, `${this.expr(sc, 1)}`, whole(), '0.5', '4294967296']);
        const step = this.pick(['1', '2', '3', '4']);
        const start = this.pick([`(${i} + ${at}) * ${step}`, `${i} * ${step} + ${at}`, `${at} * 2 + ${i} * ${step} - ${whole()}`, `${step} * ${i} - ${at}`, `${i} + ${at} - ${at}`, `${i} * ${step}`]);
        const w = this.pick(sc.writes);
        return [`const ${m} = Math.min(${this.chance(0.5) ? this.pick(['2', '3', '4', '2.5']) : this.expr(sc, 1)}, 6), ${at} = ${from};`,
            `for (let ${i} = ${this.pick(['0', '0', '0', '1', '-2'])}; ${i} ${this.pick(['<', '<', '<='])} ${m}; ${i}++) {`,
            `    const ${o} = ${start};`,
            `    ${a}[${o} + ${whole()}] = ${this.known({ ...sc, reads: [...sc.reads, i] }, 1)};`,
            ...(this.chance(0.5) ? [`    ${a}[${o}] = ${i};`] : []),
            `    ${w} += (${b}[${this.pick([o, `${o} + 1`, `${i} * ${step} + ${whole()}`, `(${at} + ${i}) * ${step} + 1`])}] ?? 0.5);`, '}'];
    }

    private answer(sc: Scope): string {
        switch (this.ret) {
            case 'string': return this.text(sc, 0);
            case 'number[]': return this.list(sc, 0);
            case 'Pt[]': return this.objList(sc, 0);
            case 'Pt': return this.item(sc, 0);
            default: return this.expr(sc, 0);
        }
    }

    /** A number a generic function or class answers, used with one type or another. */
    private genericNumber(sc: Scope, depth: number): string {
        const x = this.known(sc, depth + 1);
        return this.pick([`firstOf([${x}, 1], (v) => v > 0, 2)`, `firstOf(['a', ${this.lit()}], (v) => v.length > 0, 'zz').length`, `mapOf([${x}, 2], (v) => \`\${v}\`).join('').length`, `mapOf(['q', ${this.lit()}], (s) => s.length).length`,
            `new Box(${x}).swap(3).value`, `pet(${x}).speak(${x})`, `pet(${x}).loud`, `tagged(pet(${x}))`, `new Pup(${x}).speak(2)`, `(pet(${x}) instanceof Dog ? 1 : 2)`, `ledger.note(${x})`, `caughtCode(${x})`, `(new Box(${this.lit()}).swap('b').was ?? '').length`, `new Box<number | null>(null).swap(${x}).seen`, `safe(() => checked(${x}), -1)`, `safe(() => checked(${x}) > 0 ? 'y' : 'no', 'none').length`]);
    }

    /** A value of any type, told apart by what it is, kept beside others and taken for what it was. */
    private anyStmt(sc: Scope, inner: Scope): string[] {
        const k = this.fresh('A');
        const w = sc.writes.length > 0 ? this.pick(sc.writes) : null;
        const pt = this.objects && this.chance(0.4);
        const value = pt ? this.item(sc, 1) : this.pick([this.known(sc, 1), this.lit(), this.cond(sc, 1), 'null', 'undefined', `[${this.known(sc, 1)}, 2]`, `[${this.lit()}]`, `{ q: ${this.known(sc, 1)}, r: ${this.lit()} }`,
            `new Keep().put(${this.known(sc, 1)})`, '(n: number): number => n + 1', `new Map<number, number>([[1, ${this.known(sc, 1)}]])`]);
        const out = [`const ${k}: unknown = ${value};`];
        if (w) out.push(`${w} += gauge(${k})${this.chance(0.5) ? ` + new Keep().put(${k}).put(${this.pick([k, this.lit(), 'null'])}).total()` : ''};`);
        if (w && this.chance(0.5)) out.push(`if (typeof ${k} === 'number') ${w} = ${k}; else if (typeof ${k} === 'string') ${w} += ${k}.length;`);
        if (w && pt) out.push(`${w} += (${k} as Pt).x;`, `(${k} as Pt).y = ${this.known(sc, 1)};`);
        if (this.chance(0.4)) out.push(`if (${this.pick([`${k} instanceof Keep`, `Array.isArray(${k})`, `${k} === null`, `typeof ${k} === 'object'`, `!${k}`])}) {`, ...this.block(inner, 1).map((l) => `    ${l}`), '}');
        return out;
    }

    /** A number read out of a text or written as it, an enum's member, an object made where it is handed over, a spread. */
    private formNumber(sc: Scope, depth: number): string {
        const text = (): string => (this.chance(0.4) ? this.pick([`'12'`, `' 0x1f '`, `'-7.25e2'`, `'1e400'`, `'.5px'`, `'Infinity'`, `''`]) : this.text(sc, depth + 1));
        const list = (): string => (sc.lists.length > 0 && this.chance(0.6) ? this.pick(sc.lists) : `[${this.expr(sc, depth + 1)}, ${this.known(sc, depth + 1)}]`);
        const tone = (): string => this.pick(['Tone.Low', 'Tone.Mid', `(${this.cond(sc, 2)} ? Tone.High : Tone.Low)`]);
        switch (this.pick(['read', 'read', 'read', 'base', 'extreme', 'enum', 'options', 'options', 'written', 'point', 'array', 'runner'])) {
            case 'read': return this.pick([`Number(${text()})`, `(+${text()})`, `parseFloat(${text()})`, `Number(${this.cond(sc, 2)})`, `Number(${this.expr(sc, depth + 1)})`]);
            case 'base': return this.chance(0.3) ? `parseInt(${text()})` : `parseInt(${text()}, ${this.pick(['10', '16', '2', '36', '7', '1', this.known(sc, 2)])})`;
            case 'extreme': return `Math.${this.pick(['max', 'min'])}(${this.pick([`...${list()}`, `${this.known(sc, 2)}, ...${list()}`, `...${list()}, ...${list()}, 3`])})`;
            case 'enum': return this.pick([tone(), `TONES[${tone()}]`, `({ [Word.A]: ${this.known(sc, 2)}, [Word.B]: 2 } as Record<Word, number>)[${this.cond(sc, 2)} ? Word.A : Word.B]`, `toned(${tone()})`, `(${tone()} === Tone.High ? 1 : Word.B.length)`]);
            case 'options': return `opted(${this.known(sc, 2)}${this.pick(['', ', {}', `, { k: ${this.known(sc, 2)} }`, `, { s: ${this.lit()}, p: { x: ${this.known(sc, 2)}, y: 1, on: true } }`, `, ${this.cond(sc, 2)} ? { s: 'opt' } : {}`])})`;
            case 'written': return `${this.formText(sc, depth + 1)}.length`;
            case 'point': return `(${this.lit()}.codePointAt(${this.small(sc)}) ?? ${this.known(sc, 2)})`;
            case 'array': return `new Array<number>(${this.small(sc)}).${this.pick(['length', `fill(${this.known(sc, 2)}).length`, `fill(${this.known(sc, 2)})[1]!`])}`;
            default: return `ran({ n: ${this.known(sc, 2)}, run(x) { return x * ${this.known(sc, 2)}; } }, ${this.known(sc, 2)})`;
        }
    }

    /** A text of those. */
    private formText(sc: Scope, depth: number): string {
        const x = this.known(sc, depth);
        return this.pick([`${x}.toFixed(${this.pick(['', '0', '1', '2', '7', this.small(sc)])})`, `${x}.toString()`, `${x}.toString(${this.pick(['16', '2', '36', '3', '10'])})`, `(${this.cond(sc, 2)}).toString()`,
            'Word.B', `(${this.cond(sc, 2)} ? Word.A : 'c')`, `String.fromCodePoint((${x} & 0xffff) + ${this.pick(['0', '0x10000'])})`]);
    }

    /** A `let` given its value later, a walk of an array written there, of a text or of entries(), an array of so many places. */
    private formStmt(sc: Scope): string[] {
        const indent = (lines: readonly string[]): string[] => lines.map((l) => `    ${l}`);
        const inner: Scope = { ...sc, depth: sc.depth + 1 };
        if (sc.writes.length === 0 || sc.depth >= 2 || this.chance(0.4)) {
            if (this.chance(0.3) && this.arrays) {
                const l = this.fresh('l');
                const line = `const ${l}: number[] = new Array(${this.small(sc)})${this.chance(0.7) ? `.fill(${this.known(sc, 1)})` : ''};`;
                sc.lists.push(l);
                return [line];
            }
            const v = this.fresh('v'), p = this.fresh('p');
            const point = (): string => `{ x: ${this.known(sc, 2)}, y: ${this.known(sc, 2)}, on: ${this.cond(sc, 2)} }`;
            const out = [`let ${v}: number, ${p}: Pt;`, `if (${this.cond(sc, 1)}) {`, ...(sc.depth < 2 ? indent(this.block({ ...inner, loop: null }, 1)) : []), `    ${v} = ${this.known(sc, 1)};`, `    ${p} = ${point()};`,
                `} else { ${v} = ${this.known(sc, 1)}; ${p} = ${point()}; }`];
            sc.reads.push(v, `${p}.x`);
            sc.writes.push(v, `${p}.y`);
            return out;
        }
        this.hasLoop = true;
        const w = this.pick(sc.writes), a = this.fresh('a'), b = this.fresh('b');
        const loop = (reads: readonly string[], texts: readonly string[] = []): string[] => {
            const s: Scope = { ...inner, depth: 2, loop: 'for', reads: [...sc.reads, ...reads], counters: [...sc.counters, ...reads.slice(0, 1)], texts: [...sc.texts, ...texts] };
            return indent([...(this.chance(0.3) ? [`if (${this.cond(s, 1)}) continue;`] : []), ...this.block(s, 1)]);
        };
        switch (this.pick(['text', 'pairs', 'words', 'entries', 'tuple'])) {
            case 'text': return [`for (const ${a} of ${sc.texts.length > 0 ? `${this.pick(sc.texts)}.slice(0, 12)` : this.lit()}) {`, ...loop([], [a]), `    ${w} += ${a}.${this.pick(['length', 'codePointAt(0)! & 15'])};`, '}'];
            case 'pairs': return [`for (const [${a}, ${b}] of [[${this.known(sc, 1)}, 1], [${this.known(sc, 1)}, ${this.known(sc, 1)}]] as const) {`, ...loop([a, b]), `    ${w} += ${a} - ${b};`, '}'];
            case 'tuple': {
                const t = this.fresh('t'), placed = this.chance(0.5);
                return [`const ${t}: [number, number, number] = [${this.known(sc, 1)}, ${this.known(sc, 1)}, 4];`, `for (const ${placed ? `[${b}, ${a}]` : a} of ${t}${placed ? '.entries()' : ''}) {`,
                    ...loop([a]), `    ${t}[${this.pick(['0', '1', '2'])}] += ${a};`, `    ${w} += ${a}${placed ? ` * ${b}` : ''};`, '}'];
            }
            case 'words': return [`for (const ${a} of ['', 'q', 'left'] as const) {`, ...loop([], [a]), `    ${w} += ${a}.length;`, '}'];
            default: return [`for (const [${a}, ${b}] of ${sc.lists.length > 0 ? `${this.pick(sc.lists)}.slice(0, 9)` : `[1, ${this.known(sc, 1)}]`}.entries()) {`, ...loop([a]), `    ${w} += ${a} * ${b};`, '}'];
        }
    }

    /** A `try`, what it catches and does last, a throw, or a jump past a loop by its name. */
    private riskyStmt(sc: Scope): string[] {
        const indent = (lines: readonly string[]): string[] => lines.map((l) => `    ${l}`);
        if (sc.depth >= 2) return sc.writes.length > 0 ? [`${this.pick(sc.writes)} = checked(${this.known(sc, 1)});`] : [];
        const inner: Scope = { ...sc, depth: sc.depth + 1 };
        const some = (): string[] => indent(this.block(inner, 1 + Math.floor(this.r() * 2)));
        switch (this.pick(['try', 'try', 'try', 'last', 'last', 'throw', 'named', 'any', 'any'])) {
            case 'any': return this.anyStmt(sc, inner);
            case 'throw': return [`if (${this.cond(sc, 1)} && ${this.known(sc, 1)} > ${this.pick(['0', '100', '1e9'])}) throw ${this.pick([`new Error(${this.lit()})`, `'thrown'`, this.known(sc, 2), `new RangeError('r')`])};`];
            case 'named': {
                const l = this.fresh('L'), i = this.fresh('i'), j = this.fresh('j');
                this.hasLoop = true;
                const loop: Scope = { ...inner, depth: 3, loop: 'for', reads: [...sc.reads, i, j], counters: [...sc.counters, i, j] };
                return [`${l}: for (let ${i} = 0; ${i} < 3; ${i}++) {`, `    for (let ${j} = 0; ${j} < 3; ${j}++) {`, ...indent(indent(this.block(loop, 1))),
                    `        if (${this.cond(loop, 1)}) ${this.pick(['continue', 'break'])} ${l};`, ...indent(indent(this.block(loop, 1))), '    }', '}'];
            }
            default: {
                const e = this.fresh('E');
                const caught = this.pick([[`} catch (${e}) {`, ...(sc.writes.length > 0 ? [`    ${this.pick(sc.writes)} += ${e} instanceof Error ? ${e}.message.length : typeof ${e} === 'number' ? ${e} : 3;`] : []), ...some()], ['} catch {', ...some()]]);
                const last = kindLast(this.r()) ? ['} finally {', ...indent(this.block({ ...inner, loop: null, depth: 3 }, 1))] : [];
                const risky = sc.writes.length > 0 && this.chance(0.7) ? [`    ${this.pick(sc.writes)} = checked(${this.known(sc, 1)});`] : [];
                return ['try {', ...some(), ...risky, ...(this.chance(0.5) ? some() : []), ...(last.length === 0 || this.chance(0.5) ? caught : []), ...last, '}'];
            }
        }
    }

    /** A small whole number: an index that is sometimes past the end. */
    private small(sc: Scope): string {
        return this.chance(0.5) ? this.pick(['0', '1', '2', '3']) : `((${this.expr(sc, 2)}) & 3)`;
    }

    private deepNumber(sc: Scope, depth: number): string {
        const all = [...sc.rows.map((r) => [`(${r}[${this.small(sc)}]?.length ?? -1)`, `(${r}[${this.small(sc)}]?.[${this.small(sc)}] ?? ${this.expr(sc, depth + 1)})`, `${r}.length`,
            `${r}.map((r) => r.length).reduce((a, b) => a + b, 0)`, `${r}.filter((r) => r.length > 1).length`, `(${r}.find((r) => r.length === 2)?.[0] ?? 0)`]),
        ...sc.marks.map((m) => [`(${m}[${this.small(sc)}] ? 1 : 0)`, `${m}.indexOf(${this.cond(sc, 2)})`, `(${m}.includes(true) ? 1 : 0)`, `${m}.filter((b) => !b).length`]),
        ...sc.gaps.map((g) => [`(${g}[${this.small(sc)}] ?? ${this.expr(sc, depth + 1)})`, `(${g}[${this.small(sc)}] === null ? 1 : 0)`, `${g}.indexOf(null)`, `${g}.map((x) => (x ?? 1) * 1).length`]),
        ...sc.nests.map((n) => [`(${n}.get(${this.small(sc)})?.size ?? 0)`, `(${n}.get(${this.small(sc)})?.has(${JSON.stringify(this.pick(['a', 'b']))}) ? 1 : 0)`, `[...${n}.values()].length`])];
        return all.length > 0 ? this.pick(this.pick(all)) : '3';
    }

    private deepStmt(sc: Scope): string[] {
        const made = (to: string[], prefix: string, text: (n: string) => string): string[] => { const n = this.fresh(prefix); const line = text(n); to.push(n); return [line]; };
        if (sc.rows.length === 0 || this.chance(0.1)) {
            return made(sc.rows, 'R', (n) => `let ${n}: number[][] = [[${this.known(sc, 1)}], [${this.known(sc, 1)}, 2]${sc.lists.length > 0 ? `, ${this.pick(sc.lists)}` : ''}];`);
        }
        if (sc.marks.length === 0 && this.chance(0.3)) return made(sc.marks, 'K', (n) => `const ${n}: boolean[] = [${this.cond(sc, 1)}, true];`);
        if (sc.gaps.length === 0 && this.chance(0.3)) return made(sc.gaps, 'P', (n) => `const ${n}: (number | null)[] = [null, ${this.known(sc, 1)}];`);
        if (sc.nests.length === 0 && this.chance(0.3)) return made(sc.nests, 'Y', (n) => `const ${n} = new Map<number, Set<string>>();`);
        const r = this.pick(sc.rows), i = this.small(sc);
        const row = `${r}[${i}]`;
        const out = [[`if (${r}.length < 9) ${r}.push([${this.known(sc, 1)}]);`], [`${row}?.push(${this.known(sc, 1)});`], [`if (${r}.length > ${i}) ${r}[${i}] = ${r}[0] ?? [];`], [`${r}.reverse();`], [`${r}.splice(${i}, 1);`],
            [`if (${r}.length > 0 && ${r}[0]!.length > 0) ${r}[0]![0]! += ${this.known(sc, 1)};`], [`${r} = [...${r}.slice(0, 3), [1]];`],
            ...sc.marks.map((m) => [`${m}[${i}] = ${this.cond(sc, 1)};`]), ...sc.gaps.map((g) => [this.chance(0.5) ? `${g}[${i}] = null;` : `if (${g}.length < 9) ${g}.push(${this.known(sc, 1)});`]),
            ...sc.nests.map((n) => [`{ const s = ${n}.get(${i}) ?? new Set<string>(); s.add(${JSON.stringify(this.pick(['a', 'b', 'c']))}); ${n}.set(${i}, s); }`])];
        if (sc.writes.length > 0 && sc.depth < 2) out.push([`for (const r of ${r}) for (const x of r) { ${this.pick(sc.writes)} += x; }`]);
        return this.pick(out);
    }

    /** A table's key: few, so they meet; array indices among them, which an object lists first. */
    private entryKey(sc: Scope): string {
        if (this.chance(0.3)) return this.pick(['`k${', '`${', '`0${']) + `((${this.expr(sc, 2)}) | 0) & 3}\``;
        return this.strings && this.chance(0.2) ? `${this.text(sc, 2)}.slice(0, 2)` : JSON.stringify(this.pick(['a', 'b', '7', '10', '01', '', 'k1', '-1', '4294967295']));
    }

    private tableNumber(sc: Scope, depth: number): string {
        if (this.chance(0.25)) {
            const s = this.lit(), t = this.lit();
            return this.pick([`${s}.split(${t}).length`, `${s}.replace(${t}, ${this.lit()}).length`, `${s}.trim().length`, `(${s}[${this.index(sc)}] ?? 'none').length`, `(${s}.at(${this.index(sc)}) ?? '').length`,
                `[${this.known(sc, depth + 1)}, 2].join(${t}).length`, `(Number.isInteger(${this.expr(sc, depth + 1)}) ? 1 : 0)`, `[3, ${this.known(sc, depth + 1)}].concat(1, [2]).reverse()[0]! * 1`, `((${this.known(sc, depth + 1)}) ** 2)`]);
        }
        if (sc.shelves.length > 0 && this.chance(0.3)) {
            const s = this.pick(sc.shelves), k = this.entryKey(sc);
            return this.pick([`(${s}[${k}]?.length ?? 0)`, `Object.keys(${s}).length`, `(${s}[${k}] ??= [1]).length`, `(${s}[${k}] ??= []).push(${this.known(sc, depth + 1)})`]);
        }
        if (sc.tables.length === 0) return '1';
        const t = this.pick(sc.tables), k = this.entryKey(sc);
        return this.pick([`(${t}[${k}] ?? ${this.expr(sc, depth + 1)})`, `(${t}[${k}] ?? 0)`, `Object.keys(${t}).length`, `(${k} in ${t} ? 1 : 0)`, `(${t}[${k}] === undefined ? 1 : 0)`,
            `Object.keys(${t}).join().length`, `Object.values(${t}).reduce((s, x) => s + x, 0)`, `Object.entries(${t}).length`, `[...Object.values(${t}), 1].length`, `new Set(Object.keys(${t})).size`]);
    }

    private tableStmt(sc: Scope): string[] {
        if (sc.tables.length === 0 || this.chance(0.15)) {
            const t = this.fresh('T');
            const from = sc.tables.length > 0 && this.chance(0.6) ? `...${this.pick(sc.tables)}, ` : '';
            const line = `let ${t}: Record<string, number> = { ${from}${this.chance(0.5) ? `a: ${this.known(sc, 1)}, 10: 1, ` : ''}[${this.entryKey(sc)}]: ${this.known(sc, 1)} };`;
            sc.tables.push(t);
            return [line];
        }
        if (sc.shelves.length === 0 && this.chance(0.3)) {
            const s = this.fresh('H');
            sc.shelves.push(s);
            return [`const ${s}: Record<string, number[]> = {};`];
        }
        const t = this.pick(sc.tables), k = this.entryKey(sc);
        switch (this.pick(['set', 'set', 'add', 'delete', 'walk', 'walk', 'shelf', 'step'])) {
            case 'set': return [`${t}[${k}] = ${this.known(sc, 0)};`];
            case 'add': return [`${t}[${k}] = (${t}[${k}] ?? 0) ${this.pick(['+', '*', '-'])} ${this.known(sc, 1)};`];
            case 'step': return [`if (${JSON.stringify('a')} in ${t}) ${t}.a!++;`];
            case 'delete': return [`delete ${t}[${k}];`];
            case 'shelf': return sc.shelves.length > 0 ? [`(${this.pick(sc.shelves)}[${k}] ??= []).push(${this.known(sc, 1)});`] : [`delete ${t}.b;`];
            default: {
                if (sc.depth >= 2 || sc.counters.length >= 2) return [`delete ${t}.a;`];
                const x = this.fresh('n'), v = this.fresh('v');
                const inner: Scope = { ...sc, depth: sc.depth + 1, loop: 'for', counters: [...sc.counters], reads: [...sc.reads, v] };
                this.hasLoop = true;
                // What the walk adds is not reached, and what it deletes is passed over.
                return this.chance(0.5)
                    ? [`for (const ${x} in ${t}) {`, `    const ${v} = ${t}[${x}]! * 1;`, ...this.block(inner, 1).map((l) => `    ${l}`), ...(this.chance(0.3) ? [`    delete ${t}[${x} + '0'];`] : []), '}']
                    : [`for (const [${x}, ${v}] of Object.entries(${t})) {`, ...(sc.writes.length > 0 ? [`    ${this.pick(sc.writes)} = ${x}.length + ${v};`] : [`    ${t}[${x}] = 1;`]), ...this.block(inner, 1).map((l) => `    ${l}`), '}'];
            }
        }
    }

    /** Of any of several types. */
    private mix(sc: Scope, depth: number): string {
        if (sc.mixes.length > 0 && this.chance(0.25)) return this.pick(sc.mixes);
        switch (this.pick(['num', 'num', 'text', 'bool', 'none', 'list', 'fig', 'either'])) {
            case 'text': return this.strings ? `${this.text(sc, depth + 1)}.slice(0, 9)` : this.lit();
            case 'bool': return this.cond(sc, depth + 1);
            case 'none': return this.pick(['null', 'undefined']);
            case 'list': return sc.lists.length > 0 ? this.pick(sc.lists) : `[${this.known(sc, depth + 1)}, 1]`;
            case 'fig': return this.fig(sc, depth + 1);
            case 'either': return `(${this.cond(sc, depth + 1)} ? ${this.known(sc, depth + 1)} : ${this.lit()})`;
            default: return this.known(sc, depth);
        }
    }

    private fig(sc: Scope, depth: number): string {
        if (sc.figs.length > 0 && (depth > 1 || this.chance(0.4))) return this.pick(sc.figs);
        switch (this.pick(['c', 'c', 'b', 'n'])) {
            case 'c': return `({ kind: 'c', r: ${this.known(sc, depth + 1)}${this.chance(0.4) ? `, tag: ${this.lit()}` : ''} } as Fig)`;
            case 'b': return `({ kind: 'b', xs: [${this.known(sc, depth + 1)}], r: ${this.lit()} } as Fig)`;
            default: return `({ kind: 'n', w: ${depth > 1 ? this.known(sc, depth) : this.mix(sc, depth + 1)}, next: ${sc.figs.length > 0 && this.chance(0.6) ? this.pick(sc.figs) : 'null'} } as Fig)`;
        }
    }

    /** A number out of a value of several types. */
    private mixNumber(sc: Scope, depth: number): string {
        if (sc.figs.length > 0 && this.chance(0.4)) {
            const g = this.pick(sc.figs);
            return this.pick([`figNum(${g})`, `('xs' in ${g} ? ${g}.xs.length : 2)`, `(${g}.kind === 'c' ? ${g}.r : 5)`, `(${g}.kind === 'n' ? mixNum(${g}.w) : ${g}.kind.length)`,
                `(${g} === ${this.pick(sc.figs)} ? 1 : 0)`, `figNum({ ...${g} })`]);
        }
        if (sc.mixes.length === 0) return `mixNum(${this.mix(sc, depth + 1)})`;
        const m = this.pick(sc.mixes);
        return this.pick([`mixNum(${m})`, `(typeof ${m} === 'number' ? ${m} : 4)`, `(typeof ${m} === 'string' ? ${m}.length : ${this.known(sc, depth + 1)})`, `(${m} ? 1 : 0)`,
            `(Array.isArray(${m}) ? ${m}.length : 0)`, `(${m} === ${this.pick(sc.mixes)} ? 1 : 0)`, `(${m} == null ? 1 : 0)`, `(typeof ${m}).length`, `mixText(${m}).length`, `mixNum(${m} ?? 6)`]);
    }

    private mixStmt(sc: Scope): string[] {
        const indent = (lines: readonly string[]): string[] => lines.map((l) => `    ${l}`);
        // Declared through a cast, and given through one: what it is given narrows nothing.
        if (sc.mixes.length === 0 || this.chance(0.2)) {
            const m = this.fresh('U');
            const line = `let ${m} = (${this.mix(sc, 0)}) as Mix;`;
            sc.mixes.push(m);
            return [line];
        }
        if (sc.figs.length === 0 || this.chance(0.15)) {
            const g = this.fresh('G');
            const line = `let ${g} = ${this.fig(sc, 1)};`;
            sc.figs.push(g);
            return [line];
        }
        const m = this.pick(sc.mixes), g = this.pick(sc.figs);
        const kind = this.pick(['give', 'give', 'test', 'test', 'switch', 'switch', 'field', 'grow', 'cases', 'into']);
        if (kind === 'give' || sc.depth >= 3) return [this.chance(0.7) ? `${m} = (${this.mix(sc, 0)}) as Mix;` : `${g} = ${this.fig(sc, 0)};`];
        // Where a test stands the one tested is not given another, nor asked again which it is.
        const inner: Scope = { ...sc, depth: sc.depth + 1, mixes: sc.mixes.filter((x) => x !== m), figs: sc.figs.filter((x) => x !== g), loop: sc.loop && 'while' };
        const body = (more: Partial<Scope>): string[] => indent(this.block({ ...inner, ...more }, 1 + Math.floor(this.r() * 2)));
        switch (kind) {
            case 'test': return m.startsWith('U') && this.chance(0.5)
                ? [`if (typeof ${m} === 'number') {`, ...body({ reads: [...sc.reads, m] }), `} else if (typeof ${m} === 'string') {`, ...body({ texts: [...sc.texts, m] }), '}']
                : [`if (${g}.kind === 'b') {`, ...body({ lists: [...sc.lists, `${g}.xs`], texts: [...sc.texts, `${g}.r`] }), '}'];
            case 'switch': {
                const end = (): string[] => (this.chance(0.75) ? ['    break;'] : []);
                const early = (): string[] => (this.chance(0.3) ? [`    if (${this.cond(inner, 1)}) break;`] : []);
                return [`switch (${g}.kind) {`, `case 'c': {`, ...body({ reads: [...sc.reads, `${g}.r`] }), `    ${g}.r += 1;`, '    break;', '}',
                    `case 'n':`, ...early(), `    ${g}.w = ${this.known(inner, 1)};`, ...(this.chance(0.4) ? [`    ${g}.next = ${g};`] : []), ...end(), ...(this.chance(0.5) ? ['default: {', ...body({}), '}'] : []), '}'];
            }
            case 'cases': return [`switch ((${this.expr(sc, 1)} | 0) & 3) {`, 'case 0:', 'case 2: {', ...body({}), '}', ...(this.chance(0.5) ? ['    break;'] : []), 'case 1:', `    ${m} = (${this.mix(inner, 1)}) as Mix;`, '}'];
            case 'field': return [`if (${g}.kind === 'c') ${g}.tag = ${this.lit()};`];
            case 'grow': return [`if (typeof ${m} === 'number') ${m} ${this.pick(['+=', '-=', '*='])} ${this.known(inner, 1)}; else if (Array.isArray(${m}) && ${m}.length < 12) ${m}.push(${this.known(inner, 1)});`];
            default: { const v = this.fresh('v'); const line = `let ${v} = ${this.mixNumber(sc, 0)};`; sc.reads.push(v); sc.writes.push(v); return [line]; }
        }
    }

    /** A number that may be nothing. */
    private maybe(sc: Scope, depth: number): string {
        const roll = this.r();
        if (sc.nils.length > 0 && (depth >= 2 || roll < 0.35)) return this.pick(sc.nils);
        if (roll < 0.45) return 'undefined';
        if (roll < 0.55) return 'null';
        if (roll < 0.7 && sc.lists.length > 0) return `${this.pick(sc.lists)}[${this.index(sc)}]`;
        if (roll < 0.75 && sc.nilPts.length > 0) return `${this.pick(sc.nilPts)}?.x`;
        if (roll < 0.85) return `(${this.cond(sc, depth + 1)} ? ${this.expr(sc, depth + 1)} : ${this.pick(['null', 'undefined'])})`;
        return this.expr(sc, depth + 1);
    }

    /** A number read through what may be nothing. */
    private nilNumber(sc: Scope, depth: number): string {
        if (sc.nilPts.length > 0 && this.chance(0.35)) {
            const q = this.pick(sc.nilPts);
            return this.pick([`(${q}?.x ?? ${this.expr(sc, depth + 1)})`, `(${q} ? ${q}.y : ${this.expr(sc, depth + 1)})`, `(${q}?.on ? 1 : 0)`]);
        }
        if (sc.nils.length === 0) return `(${this.expr(sc, depth + 1)})`;
        const n = this.pick(sc.nils);
        switch (this.pick(['or', 'or', 'is', 'loose', 'bang', 'truth', 'same'])) {
            case 'is': return `(${n} === ${this.pick(['undefined', 'null'])} ? 1 : 0)`;
            case 'loose': return `(${n} == null ? ${this.expr(sc, depth + 1)} : ${n} + 1)`;
            case 'bang': return `(${n}! * ${this.pick(['1', '2', '-0.5'])})`;
            case 'truth': return `(${n} ? 1 : 0)`;
            case 'same': return `(${n} === ${this.pick(sc.nils)} ? 1 : 0)`;
            default: return `(${n} ?? ${this.expr(sc, depth + 1)})`;
        }
    }

    private nilStmt(sc: Scope): string[] {
        if (sc.nils.length === 0 || this.chance(0.3)) {
            if (this.objects && this.chance(0.4)) {
                const q = this.fresh('Q');
                const line = `let ${q}: Pt | null | undefined = ${this.chance(0.4) ? this.pick(['null', 'undefined']) : this.item(sc, 1)};`;
                sc.nilPts.push(q);
                return [line];
            }
            const n = this.fresh('N');
            // Declared through a cast, so what it is first given narrows nothing.
            const line = `let ${n} = (${this.maybe(sc, 0)}) as number | null | undefined;`;
            sc.nils.push(n);
            return [line];
        }
        const n = this.pick(sc.nils);
        if (this.chance(0.4) && sc.depth < 3) {
            const inner: Scope = { ...sc, depth: sc.depth + 1, reads: [...sc.reads, `${n}!`] };
            return [`if (${n} ${this.pick(['!== undefined', '!= null', '!== null'])}) {`, ...this.block(inner, 1 + Math.floor(this.r() * 2)).map((l) => `    ${l}`), '}'];
        }
        if (sc.nilPts.length > 0 && this.chance(0.3)) return [`${this.pick(sc.nilPts)} = ${this.chance(0.5) ? this.pick(['null', 'undefined']) : this.item(sc, 1)};`];
        return [`${n} = ${this.maybe(sc, 0)};`];
    }

    /** The declarations of the program's module variables, and their names by what they hold. */
    readonly declared: string[] = [];
    private readonly held = { fns: [] as string[], bufs: [] as string[], trios: [] as string[], nums: [] as string[], nils: [] as string[], lists: [] as string[], pts: [] as string[], mixes: [] as string[], accs: [] as string[] };

    /** The module's variables, some of each kind; written first, so every function may use them. */
    private declare(): void {
        if (!this.module || this.declared.length > 0) return;
        const add = (to: string[], text: (name: string) => string): void => { const n = `${this.module}${this.declared.length}`; to.push(n); this.declared.push(text(n)); };
        add(this.held.nums, (n) => `let ${n} = ${this.pick(LITERALS)};`);
        add(this.held.nums, (n) => `let ${n} = ${this.held.nums[0]} * 2;`);
        add(this.held.accs, (n) => `let ${n} = new Acc(${this.pick(LITERALS)});`);
        add(this.held.fns, (n) => `let ${n}: ((x: number) => number) | null = null;`);
        const type = this.pick(ARRAYS);
        add(this.held.bufs, (n) => `let ${n} = new ${type}(${Math.floor(this.r() * 7)});`);
        this.arrayTypes.set(this.held.bufs[0]!, type);
        add(this.held.trios, (n) => `let ${n}: [number, number, boolean] = [${this.pick(LITERALS)}, ${this.pick(LITERALS)}, false];`);
        if (this.several) add(this.held.mixes, (n) => `let ${n} = ${this.pick(['1', '"q"', 'null', 'true'])} as Mix;`);
        if (this.nothing) add(this.held.nils, (n) => `let ${n} = null as number | null | undefined;`);
        if (this.arrays) add(this.held.lists, (n) => `let ${n}: number[] = [1, ${this.pick(LITERALS)}];`);
        if (this.objects) add(this.held.pts, (n) => `let ${n}: Pt | null | undefined = ${this.chance(0.5) ? 'null' : '{ x: 1, y: 2, on: false }'};`);
    }

    /** A number that is no element an array may lack: what a field holds must be one (the layer refuses the rest). */
    private known(sc: Scope, depth: number): string {
        return `(1 * ${this.expr(sc, depth + 1)})`;
    }

    /** The functions of numbers in scope, by name, and whether one is being written: it calls none that could call it. */
    private fnsIn: string[] = [];
    private inside = 0;

    /** `(x) => ...`, or with a body that writes what it is written among. */
    private arrow(sc: Scope, depth: number): string {
        const x = this.fresh('z');
        this.inside++;
        const inner: Scope = { ...sc, reads: [...sc.reads, x], arrays: [...sc.arrays] };
        const body = sc.writes.length > 0 && this.chance(0.4)
            ? `{ ${this.pick(sc.writes)} ${this.pick(['=', '+=', '-='])} ${this.known(inner, depth + 1)}; return ${this.known(inner, depth + 1)}; }` : this.known(inner, depth + 1);
        this.inside--;
        return `(${x}: number) => ${body}`;
    }

    /** A number out of a function held as a value, or an array method that calls one. */
    private viaFunction(sc: Scope, depth: number): string {
        const f = this.held.fns[0]!, acc = this.pick(this.held.accs);
        const xs = sc.lists.length > 0 ? this.pick(sc.lists) : `[${this.known(sc, depth + 1)}, 2, ${this.known(sc, depth + 1)}]`;
        const kinds = ['reduce', 'some', 'find', 'map', 'filter', 'sorted'];
        switch (this.pick(this.inside > 0 ? kinds : [...kinds, 'held', 'cb', ...(this.fnsIn.length > 0 ? ['named', 'named'] : [])])) {
            case 'reduce': return `${xs}.reduce((s, ${this.fresh('z')}, i) => s + i, ${this.known(sc, depth + 1)})`;
            case 'some': { const z = this.fresh('z'); return `(${xs}.${this.pick(['some', 'every'])}((${z}) => ${z} > ${this.known(sc, depth + 1)}) ? 1 : 0)`; }
            case 'find': { const z = this.fresh('z'); return this.pick([`(${xs}.find((${z}) => ${z} < ${this.known(sc, depth + 1)}) ?? 7)`, `${xs}.findIndex((${z}, i) => ${z} * i > 3)`]); }
            case 'map': return `${xs}.map(${this.arrow(sc, depth + 1)}).length`;
            case 'filter': { const z = this.fresh('z'); return `${xs}.filter((${z}) => ${z} > ${this.known(sc, depth + 1)}).length`; }
            case 'sorted': return `(${xs}.filter((v) => v > -1e300 && v < 1e300).sort((a, b) => ${this.pick(['a - b', 'b - a'])})[${this.pick([0, 1])}]! * 1)`;
            case 'cb': return `(${acc}.cb?.(${this.known(sc, depth + 1)}) ?? 3)`;
            case 'named': return `${this.pick(this.fnsIn)}(${this.known(sc, depth + 1)})`;
            default: return `(${f}?.(${this.known(sc, depth + 1)}) ?? 2)`;
        }
    }

    private functionStmt(sc: Scope): string[] {
        const f = this.held.fns[0]!, acc = this.pick(this.held.accs);
        const taken = sc.reads.length > 0 ? this.pick(sc.reads) : '1';
        switch (this.pick(['local', 'local', 'hold', 'cycle', 'each', 'pair', 'let'])) {
            case 'local': {
                const name = this.fresh('F');
                const line = `const ${name} = ${this.arrow(sc, 1)};`;
                // In scope for this block and what is in it: the names of an inner block are not taken past it.
                if (sc.depth === 0) this.fnsIn.push(name); else return [line, `${acc}.n += ${name}(${this.known(sc, 1)});`];
                return [line];
            }
            case 'hold': return [`${f} = ${this.chance(0.2) ? 'null' : `(x) => x * 2 + ${taken}`};`];
            case 'cycle': return [`${acc}.cb = (x) => x + ${acc}.k;`, ...(this.chance(0.5) ? [`${acc} = new Acc(1);`] : [])];
            case 'pair': { const a = this.fresh('c'); return [`const ${a} = new Acc(${this.known(sc, 1)});`, `${a}.cb = (x) => { ${a}.n += x; return ${a}.n; };`, `${acc}.n = ${a}.cb!(2) + ${a}.cb!(1);`]; }
            case 'let': { const v = this.fresh('v'); const line = `let ${v} = ${this.known(sc, 1)};`; sc.reads.push(v); sc.writes.push(v); return [line]; }
            default: return sc.lists.length > 0 && sc.writes.length > 0 ? [`${this.pick(sc.lists)}.forEach((x, i) => { ${this.pick(sc.writes)} += x * i; });`] : [`${acc}.k = 2;`];
        }
    }

    /** A number out of an assignment, an increment, or an object of a class. */
    private stateNumber(sc: Scope, depth: number): string {
        if (this.chance(0.4)) {
            const b = this.held.bufs[0]!, t = this.held.trios[0]!;
            switch (this.pick(['get', 'len', 'trio', 'on', 'put', 'sub', 'made', 'dyn'])) {
                case 'get': return `(${b}[${this.index(sc)}]! * 1)`;
                case 'len': return `${b}.length`;
                case 'trio': return this.pick([`${t}[0]`, `${t}[1]`, `(${t}[0] += ${this.known(sc, depth + 1)})`, `${t}[1]++`]);
                case 'on': return `(${t}[2] ? 1 : 0)`;
                case 'put': return `(${b}[${this.index(sc)}] = ${this.expr(sc, depth + 1)})`;
                case 'sub': return `${b}.subarray(${this.index(sc)}, ${this.index(sc)}).length`;
                case 'dyn': return `([${this.known(sc, depth + 1)}, ${this.known(sc, depth + 1)}] as [number, number])[${this.pick([0, 1])}]`;
                default: return `(new ${this.pick(ARRAYS)}([${this.known(sc, depth + 1)}, 3])[${this.pick([0, 1, 2])}]! | 0)`;
            }
        }
        const acc = this.chance(0.7) ? this.pick(this.held.accs) : `new Acc(${this.known(sc, depth + 1)})`;
        if (sc.writes.length > 0 && this.chance(0.5)) {
            const v = this.pick(sc.writes);
            return this.pick([`(${v} = ${this.known(sc, depth + 1)})`, `${v}++`, `(++${v})`, `(${v} -= ${this.known(sc, depth + 1)})`, `${v}--`]);
        }
        switch (this.pick(['value', 'add', 'at', 'n', 'set', 'hold'])) {
            case 'add': return `${acc}.add(${this.known(sc, depth + 1)}).value`;
            case 'at': return `(${acc}.at(${this.index(sc)}) | 0)`;
            case 'n': return this.pick([`${acc}.n++`, `(--${acc}.k)`, `(${acc}.n += ${this.known(sc, depth + 1)})`]);
            case 'hold': return this.objects ? `${acc}.hold(${this.item(sc, depth + 1)})` : `${acc}.k`;
            default: return `${acc}.value`;
        }
    }

    private stateStmt(sc: Scope): string[] {
        if (this.chance(0.45)) {
            const b = this.held.bufs[0]!, t = this.held.trios[0]!;
            switch (this.pick(['make', 'local', 'local', 'fill', 'store', 'apart', 'trio', 'swap', 'alias'])) {
                case 'make': return [`if (${b}.length < 9) ${b}.fill(${this.known(sc, 1)}, ${this.index(sc)});`];
                case 'local': {
                    const a = this.fresh('a');
                    const type = this.pick(ARRAYS);
                    const line = `const ${a} = new ${type}((${this.known(sc, 1)} | 0) & 7);`;
                    sc.arrays.push(a);
                    this.arrayTypes.set(a, type);
                    return [line];
                }
                case 'fill': return [`${b}.set([${this.known(sc, 1)}]${`.slice(${b}.length > 0 ? 0 : 1)`});`];
                case 'store': return [`${b}[${this.index(sc)}] ${this.pick(['=', '+=', '*='])} ${this.expr(sc, 1)};`];
                case 'apart': {
                    const [x, y] = [this.fresh('v'), this.fresh('v')];
                    const line = `let [${x}, ${y}] = [${this.known(sc, 1)}, ${this.known(sc, 1)}] as [number, number];`;
                    sc.reads.push(x, y);
                    sc.writes.push(x, y);
                    return [line];
                }
                case 'trio': return [`${t} = [${this.known(sc, 1)}, ${t}[0], ${this.cond(sc, 1)}];`];
                case 'swap': return sc.writes.length > 1 ? (() => { const x = this.pick(sc.writes), y = this.pick(sc.writes); return x === y ? [`${x} = 1 * ${y};`] : [`[${x}, ${y}] = [1 * ${y}, ${this.known(sc, 1)}];`]; })() : [`${t}[1] -= 1;`];
                default: {
                    const a = this.fresh('a');
                    sc.arrays.push(a);
                    this.arrayTypes.set(a, this.arrayTypes.get(b)!);
                    return [`const ${a} = ${b};`];
                }
            }
        }
        const acc = this.pick(this.held.accs);
        switch (this.pick(['value', 'new', 'add', 'local', 'last', 'cap'])) {
            case 'value': return [`${acc}.value = ${this.known(sc, 0)};`];
            case 'new': return [`${acc} = new Acc(${this.known(sc, 1)}${this.chance(0.4) ? `, ${this.known(sc, 1)}` : ''});`];
            case 'add': return [`${acc}.add(${this.known(sc, 1)}).add(${this.known(sc, 1)});`];
            case 'last': return this.held.pts.length > 0 ? [`${this.held.pts[0]} = ${acc}.last;`] : [`${acc}.log = [];`];
            case 'cap': return this.held.lists.length > 0 ? [`if (${this.held.lists[0]}.length > 12) ${this.held.lists[0]} = ${this.held.lists[0]}.slice(3);`] : [`${acc}.k = 1;`];
            default: { const v = this.fresh('v'); const line = `let ${v} = ${this.stateNumber(sc, 0)};`; sc.reads.push(v); sc.writes.push(v); return [line]; }
        }
    }

    /** A key: a small whole number mostly, sometimes one rounded (NaN, -0 and big ones among them). */
    private collKey(sc: Scope): string {
        return this.chance(0.6) ? `((${this.expr(sc, 1)}) | 0) & 7` : `Math.round(${this.expr(sc, 1)})`;
    }

    /** A number read off a Set or a Map. */
    private collNumber(sc: Scope, depth: number): string {
        if (sc.maps.length > 0 && (sc.sets.length === 0 || this.chance(0.5))) {
            const m = this.pick(sc.maps);
            if (this.chance(0.3)) return `${m}.size`;
            // The key asked twice is one key: a get the has said no to would answer undefined, which is not a number.
            const key = this.collKey(sc);
            return `(${m}.has(${key}) ? ${m}.get(${key})! : ${this.expr(sc, depth + 1)})`;
        }
        const set = this.pick(sc.sets);
        return this.chance(0.4) ? `${set}.size` : `(${set}.has(${this.collKey(sc)}) ? 1 : 0)`;
    }

    private collStmt(sc: Scope): string[] {
        const all = [...sc.sets, ...sc.maps];
        if (all.length === 0 || this.chance(0.15)) {
            // A Map of objects, one put in and read out: the object read stays after its Map is let go of.
            if (this.objects && this.chance(0.4)) {
                const m = this.fresh('O');
                const q = this.fresh('q');
                const k = this.collKey(sc);
                const lines = [`let ${m} = new Map<number, Pt>();`, `${m}.set(${k}, { x: ${this.expr(sc, 1)}, y: ${this.expr(sc, 1)}, on: ${this.cond(sc, 1)} });`,
                    `const ${q} = ${m}.get(${k})!;`];
                const end = this.pick(['repoint', 'delete', 'clear', 'keep']);
                if (end === 'repoint') lines.push(`${m} = new Map<number, Pt>();`);
                if (end === 'delete') lines.push(`${m}.delete(${k});`);
                if (end === 'clear') lines.push(`${m}.clear();`);
                sc.items.push(q);
                return [...lines, ...(sc.writes.length > 0 ? [`${this.pick(sc.writes)} = ${q}.x + ${m}.size;`] : [])];
            }
            const map = this.chance(0.45);
            const c = this.fresh(map ? 'M' : 'S');
            (map ? sc.maps : sc.sets).push(c);
            return [`let ${c} = new ${map ? 'Map<number, number>' : 'Set<number>'}();`];
        }
        const c = this.pick(all);
        const map = sc.maps.includes(c);
        const walked = sc.walking.includes(c);
        const roll = this.r();
        if (roll < 0.4 && !walked) return [map ? `${c}.set(${this.collKey(sc)}, (${this.expr(sc, 1)}) | 0);` : `${c}.add(${this.collKey(sc)});`];
        if (roll < 0.6) return [`${c}.delete(${this.collKey(sc)});`];
        if (roll < 0.65) return [walked || this.chance(0.5) ? `${c}.clear();` : `${c} = new ${map ? 'Map<number, number>' : 'Set<number>'}();`];
        if (roll < 0.85 && sc.depth < 2) {
            // A walk over it: what the body deletes ahead is passed over; nothing adds to it while it is walked.
            const v = this.fresh('e');
            const k = this.fresh('k');
            const inner: Scope = { ...sc, reads: [...sc.reads, v, ...(map ? [k] : [])], walking: [...sc.walking, c], loop: 'for', depth: sc.depth + 1 };
            const head = map ? `for (const [${k}, ${v}] of ${c}) {` : `for (const ${v} of ${c}) {`;
            this.hasLoop = true;
            return [head, ...this.block(inner, 1 + Math.floor(this.r() * 2)).map((l) => `    ${l}`), '}'];
        }
        const w = sc.writes.length > 0 ? this.pick(sc.writes) : null;
        return w ? [`${w} = ${this.collNumber(sc, 1)};`] : [`${c}.delete(${this.collKey(sc)});`];
    }

    private listStmt(sc: Scope): string[] {
        if (sc.lists.length === 0 || this.chance(0.2)) {
            const l = this.fresh('L');
            const line = `let ${l}: number[] = ${this.list(sc, 0)};`;
            sc.lists.push(l);
            sc.listWrites.push(l);
            return [line];
        }
        const l = this.pick(sc.lists);
        switch (this.pick(['set', 'set', 'compound', 'push', 'pop', 'length', 'repoint', 'fill'])) {
            case 'set': return [`${l}[${this.key(sc)}] = ${this.expr(sc, 0)};`];
            case 'compound': return [`${l}[${this.key(sc)}]! ${this.pick(['+=', '-=', '*='])} ${this.expr(sc, 0)};`];
            case 'push': return [`${l}.push(${Array.from({ length: 1 + Math.floor(this.r() * 2) }, () => this.expr(sc, 1)).join(', ')});`];
            case 'pop': return [`${l}.pop();`];
            case 'length': return [`${l}.length = ((${this.expr(sc, 1)}) | 0) & 15;`];
            case 'fill': return [`${l}.fill(${this.expr(sc, 1)}${this.chance(0.5) ? `, ${this.index(sc)}` : ''});`];
            default: {
                // In a loop an array is pointed only at something no longer than 16.
                if (sc.listWrites.length === 0) return [`${l}.push(${this.expr(sc, 1)});`];
                const w = this.pick(sc.listWrites);
                return [`${w} = ${sc.loop ? `${this.list(sc, 1, true)}.slice(0, 16)` : this.list(sc, 0)};`];
            }
        }
    }

    /** A part of a string kept beside it, whatever becomes of that string after, or a walk of its units. */
    private partStmt(sc: Scope): string[] {
        const from = this.pick(sc.texts);
        const small = (): string => this.pick(['0', '1', '2', '-1', '5', `((${this.expr(sc, 2)}) & 7)`]);
        const c = this.fresh('c');
        if (sc.depth >= 2 || sc.writes.length === 0 || this.chance(0.5)) {
            const line = `const ${c}: string = ${this.pick([`${from}.slice(${small()})`, `${from}.slice(${small()}, ${small()})`, `${from}.charAt(${small()})`, `${from}[${small()}]!`, `${from}.substring(${small()}, ${small()})`])};`;
            // One that may be undefined is only compared.
            if (line.endsWith(']!;')) {
                if (sc.writes.length === 0) return [];
                return [line, ...(sc.textWrites.length > 0 ? [`${this.pick(sc.textWrites)} = ${this.lit()};`] : []), `${this.pick(sc.writes)} += ${c} === ${this.pick([this.lit(), `${from}[${small()}]`, 'undefined'])} ? 1 : ${c} !== ${this.lit()} ? 2 : 3;`];
            }
            sc.texts.push(c);
            return [line];
        }
        this.hasLoop = true;
        const i = this.fresh('i'), p = this.fresh('p'), w = this.pick(sc.writes);
        const grows = sc.textWrites.filter((t) => t !== from);
        const add = (what: string): string => (grows.length > 0 ? `if (${grows[0]}.length < 60) ${grows[0]} += ${what};` : `${w} += ${what}.length;`);
        return [`for (let ${i} = 0; ${i} < ${from}.length && ${i} < 12; ${i}++) {`, `    const ${c} = ${from}[${i}]!, ${p} = ${from}.slice(${this.pick(['0', small()])}, ${i});`,
            `    if (${c} === ${this.lit()} || ${c} === ${from}.charAt(${small()})) ${w} += 1; else if (${c} ${this.pick(['<', '>', '>=', '<='])} ${this.lit()}) ${add(c)}`,
            `    if (${p} ${this.pick(['===', '!==', '<'])} ${this.pick([this.lit(), this.pick(sc.texts)])}) ${add(this.pick([p, `(${p} + ${c})`, `(${i} + ${p})`]))}`,
            ...(this.chance(0.3) ? [`    if (${from}.length > 40) break;`] : []), `    ${w} += ${p}.${this.pick([`indexOf(${c})`, 'length', 'charCodeAt(1) | 0', `lastIndexOf(${this.lit()})`])};`, '}'];
    }

    private textStmt(sc: Scope): string[] {
        if (sc.words.length > 0 && this.chance(0.35)) {
            const w = this.pick(sc.words);
            switch (this.pick(['set', 'join', 'push', 'pop', 'length'])) {
                case 'set': return [`${w}[${this.key(sc)}] = ${this.text(sc, 1)};`];
                case 'join': return [`${w}[${this.key(sc)}] += ${this.lit()};`];
                case 'push': return [`${w}.push(${this.text(sc, 1)});`];
                case 'pop': return [`${w}.pop();`];
                default: return [`${w}.length = ((${this.expr(sc, 1)}) | 0) & 15;`];
            }
        }
        if (sc.texts.length > 0 && this.chance(0.3)) return this.partStmt(sc);
        if (sc.textWrites.length === 0 || this.chance(0.3)) {
            const t = this.fresh('t');
            const line = `let ${t}: string = ${this.text(sc, 0)};`;
            sc.texts.push(t);
            sc.textWrites.push(t);
            return [line];
        }
        const t = this.pick(sc.textWrites);
        if (sc.loop) {
            // In a loop: cut to a bound, or grow by a piece that is short.
            if (this.chance(0.5)) return [`${t} = ${this.text(sc, 1)}.slice(0, ${this.pick([0, 3, 12, 40, -2])});`];
            return [`${t} += ${this.chance(0.5) ? this.lit() : `String(${this.expr(sc, 1)})`};`];
        }
        if (this.chance(0.4)) return [`${t} += ${this.chance(0.6) ? this.text(sc, 0) : this.expr(sc, 0)};`];
        return [`${t} = ${this.text(sc, 0)};`];
    }

    private loop(sc: Scope): string[] {
        this.hasLoop = true;
        const body = (s: Scope): string[] => this.block(s, 1 + Math.floor(this.r() * 3)).map((l) => `    ${l}`);
        const roll = this.r();
        const lo = `Math.max(${this.expr(sc, 1)}, -6)`;
        const hi = `Math.min(${this.expr(sc, 1)}, 12)`;
        if (roll < 0.45) {
            const i = this.fresh('i');
            // The bound in a const of its own, or the array's length, or as written.
            const pre: string[] = [];
            let bound: string;
            const b = this.r();
            // A name, never an expression, after the `<`: the same reason as in cond.
            if (b < 0.6 || sc.arrays.length === 0) { bound = this.fresh('b'); pre.push(`const ${bound} = ${hi};`); }
            else bound = `${this.pick(sc.arrays)}.length`;
            const inner: Scope = { ...sc, reads: [...sc.reads, i], counters: [...sc.counters, i], loop: 'for', depth: sc.depth + 1 };
            return [...pre, `for (let ${i} = ${lo}; ${i} ${this.pick(['<', '<='])} ${bound}; ${i}++) {`, ...body(inner), '}'];
        }
        if (roll < 0.65) {
            const i = this.fresh('i');
            const step = this.pick([1, 2, 3]);
            const inner: Scope = { ...sc, reads: [...sc.reads, i], counters: [...sc.counters, i], loop: 'for', depth: sc.depth + 1 };
            return [`for (let ${i} = ${hi}; ${i} > ${lo}; ${i} -= ${step}) {`, ...body(inner), '}'];
        }
        if (roll < 0.85) {
            // Two closing on each other; a continue here would skip their steps.
            const a = this.fresh('l');
            const b = this.fresh('h');
            const inner: Scope = { ...sc, reads: [...sc.reads, a, b], counters: [...sc.counters, a, b], loop: 'while', depth: sc.depth + 1 };
            return [`let ${a} = ${lo};`, `let ${b} = ${hi};`, `while (${a} < ${b}) {`, ...body(inner),
                `    ${a}++;`, `    ${b}--;`, '}'];
        }
        const g = this.fresh('g');
        const inner: Scope = { ...sc, reads: [...sc.reads, g], counters: [...sc.counters, g], loop: 'while', depth: sc.depth + 1 };
        return [`let ${g} = 0;`, 'do {', ...body(inner), `    ${g}++;`, `} while (${g} < ${this.pick([1, 3, 8])} && ${this.cond(inner, 1)});`];
    }

    fn(prefix: string): { source: string; name: string } {
        const name = this.fresh(prefix);
        const nums = Array.from({ length: 1 + Math.floor(this.r() * 3) }, () => this.fresh('p'));
        const arrays = this.chance(0.7) ? Array.from({ length: this.chance(0.3) ? 2 : 1 }, () => this.fresh('a')) : [];
        const texts = this.strings && this.chance(0.6) ? Array.from({ length: this.chance(0.3) ? 2 : 1 }, () => this.fresh('s')) : [];
        this.ret = this.strings && this.chance(0.4) ? 'string' : this.arrays && this.chance(0.3) ? 'number[]'
            : this.objects && this.chance(0.3) ? this.pick(['Pt', 'Pt[]'] as const) : 'number';
        const lists = this.arrays && this.chance(0.6) ? Array.from({ length: this.chance(0.3) ? 2 : 1 }, () => this.fresh('x')) : [];
        const objs = this.objects && this.chance(0.7) ? Array.from({ length: this.chance(0.3) ? 2 : 1 }, () => this.fresh('ps')) : [];
        const items = this.objects && this.chance(0.3) ? [this.fresh('q')] : [];
        const bags = this.objects && this.chance(0.35) ? [this.fresh('b')] : [];
        const words = this.strings && this.chance(0.4) ? [this.fresh('w')] : [];
        const types = arrays.map(() => this.pick(ARRAYS));
        arrays.forEach((a, k) => this.arrayTypes.set(a, types[k]!));
        this.hasLoop = false;
        const sc: Scope = { reads: [...nums], writes: [], counters: [], arrays: [...arrays], texts: [...texts], textWrites: this.chance(0.4) ? [...texts] : [], lists: [...lists], listWrites: this.chance(0.3) ? [...lists] : [],
            objs: [...objs], objWrites: [], items: [...items], itemWrites: [], bags: [], bagWrites: [], words: [...words],
            sets: [], maps: [], walking: [], nils: [], nilPts: [], mixes: [], figs: [], tables: [], shelves: [], rows: [], marks: [], gaps: [], nests: [], loop: null, depth: 0 };
        for (const b of bags) this.holdBag(sc, b);
        this.declare();
        this.fnsIn = [];
        sc.reads.push(...this.held.nums);
        sc.writes.push(...this.held.nums);
        sc.nils.push(...this.held.nils);
        sc.mixes.push(...this.held.mixes);
        sc.lists.push(...this.held.lists);
        sc.listWrites.push(...this.held.lists);
        sc.nilPts.push(...this.held.pts);
        // The body's own statements in this scope, so its locals reach the return.
        const body: string[] = [];
        for (let k = 2 + Math.floor(this.r() * 5); k > 0; k--) body.push(...this.stmt(sc));
        const ret = this.answer(sc);
        const params = [...nums.map((p) => `${p}: number`), ...arrays.map((a, k) => `${a}: ${types[k]}`), ...texts.map((t) => `${t}: string`),
            ...lists.map((l) => `${l}: number[]`), ...objs.map((l) => `${l}: Pt[]`), ...items.map((q) => `${q}: Pt`),
            ...bags.map((b) => `${b}: Bag`), ...words.map((w) => `${w}: string[]`)];
        this.fns.push({ name, params: [...nums.map(() => 'number'), ...types, ...texts.map(() => 'string'), ...lists.map(() => 'number[]'),
            ...objs.map(() => 'Pt[]'), ...items.map(() => 'Pt'), ...bags.map(() => 'Bag'), ...words.map(() => 'string[]')], ret: this.ret, loops: this.hasLoop });
        const lines = [`export function ${name}(${params.join(', ')}): ${this.ret} {`, ...body.map((l) => `    ${l}`),
            `    return ${ret};`, '}'];
        return { source: lines.join('\n'), name };
    }
}

/**
 * `programs` programs from `seed`, each one to three functions that may call
 * the ones before them, as one module's source and its exported names.
 */
export function generateModule(seed: number, programs: number): { source: string; names: string[] } {
    const r = stream(seed);
    const parts: string[] = [];
    const names: string[] = [];
    for (let p = 0; p < programs; p++) {
        const at = Math.floor(r() * 2 ** 31);
        const g = new Generator(stream(at), stream(at ^ 0x2545f491)() < 0.35, stream(at ^ 0x6c078965)() < 0.4,
            stream(at ^ 0x1b873593)() < 0.4 ? `M${p}_` : null, stream(at ^ 0x5bd1e995)() < 0.4, stream(at ^ 0x27d4eb2f)() < 0.4, stream(at ^ 0x165667b1)() < 0.4, stream(at ^ 0x38b34ae5)() < 0.4, stream(at ^ 0x51ed270b)() < 0.4);
        const count = 1 + Math.floor(r() * 3);
        for (let k = 0; k < count; k++) {
            const f = g.fn(`f${p}_`);
            parts.push(f.source);
            names.push(f.name);
        }
        parts.push(...g.declared);
    }
    return { source: `${SHAPE}\n\n${parts.join('\n\n')}\n`, names };
}
