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
 *          loop runs to an array's length, which its body may grow. The same seed gives the same source, so a failure
 *          names a seed that reproduces it.
 */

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
const TEXTS = ['', 'a', 'ab', 'abc', 'aba', ' ', 'Hello', '0', '-1', '1e21', '3.5', 'é', '世界', '😀', '\uD800', '\uDC00', 'a\uD83D', 'NaN', 'aaaa'];
const TEXT_IN_TEMPLATE = ['', 'x', ' = ', '世', ', ', '😀'];
const ARRAYS = ['Float64Array', 'Float32Array', 'Int32Array', 'Uint32Array', 'Int16Array', 'Uint16Array',
    'Int8Array', 'Uint8Array', 'Uint8ClampedArray'];

interface Fn {
    readonly name: string;
    /** 'number', 'string', 'number[]', or a typed array's constructor. */
    readonly params: readonly string[];
    readonly ret: 'number' | 'string' | 'number[]';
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
    /** What the function being written returns. */
    private ret: 'number' | 'string' | 'number[]' = 'number';

    /** A key an array is written at: below 16, now and then below 0 (kept beside the elements). */
    private key(sc: Scope): string {
        return this.chance(0.7) ? `((${this.index(sc)}) | 0) % 16` : this.pick(['0', '1', '3', '-1', '1.5', '15']);
    }

    /** An array-of-numbers expression. */
    list(sc: Scope, depth: number): string {
        const roll = this.r();
        if (sc.lists.length > 0 && (depth >= 2 || roll < 0.45)) return this.pick(sc.lists);
        if (depth >= 2 || roll < 0.65) {
            const n = Math.floor(this.r() * 4);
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
        const l = sc.lists.length > 0 ? this.pick(sc.lists) : this.list(sc, depth + 1);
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
        const roll = this.r();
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

    constructor(private readonly r: () => number) {
        this.strings = r() < 0.5;
        this.arrays = r() < 0.4;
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
        if (this.strings && roll < 0.8) return this.textNumber(sc, depth);
        if (this.arrays && roll < 0.86 && this.chance(0.5)) return this.listNumber(sc, depth);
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
            const same = sc.arrays.filter((a) => this.arrayTypes.get(a) === t);
            return same.length > 0 ? this.pick(same) : null;
        });
        if (args.some((a) => a === null)) return f.ret === 'string' ? this.lit() : f.ret === 'number[]' ? '[1]' : this.pick(LITERALS);
        return `${f.name}(${args.join(', ')})`;
    }

    private readonly arrayTypes = new Map<string, string>();

    cond(sc: Scope, depth: number): string {
        const roll = this.r();
        if (depth < 3 && roll < 0.15) return `(${this.cond(sc, depth + 1)} ${this.pick(['&&', '||'])} ${this.cond(sc, depth + 1)})`;
        if (depth < 3 && roll < 0.2) return `!(${this.cond(sc, depth + 1)})`;
        if (this.strings && roll < 0.32) return this.textCond(sc, depth);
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
        const inner: Scope = { ...sc, reads: [...sc.reads], writes: [...sc.writes], texts: [...sc.texts], textWrites: [...sc.textWrites],
            lists: [...sc.lists], listWrites: [...sc.listWrites] };
        for (let k = 0; k < n; k++) out.push(...this.stmt(inner));
        return out;
    }

    private stmt(sc: Scope): string[] {
        if (this.strings && this.chance(0.25)) return this.textStmt(sc);
        if (this.arrays && this.chance(0.3)) return this.listStmt(sc);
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
            return [`${v} ${op} ${this.expr(sc, 0)};`];
        }
        if (roll < 0.45) return [`${this.pick(sc.writes)}${this.pick(['++', '--'])};`];
        if (roll < 0.55 && sc.arrays.length > 0) {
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
        return [`${this.pick(sc.writes)} = ${this.expr(sc, 0)};`];
    }

    private answer(sc: Scope): string {
        return this.ret === 'string' ? this.text(sc, 0) : this.ret === 'number[]' ? this.list(sc, 0) : this.expr(sc, 0);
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
                return [`${w} = ${sc.loop ? `${this.list(sc, 1)}.slice(0, 16)` : this.list(sc, 0)};`];
            }
        }
    }

    private textStmt(sc: Scope): string[] {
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
        this.ret = this.strings && this.chance(0.4) ? 'string' : this.arrays && this.chance(0.3) ? 'number[]' : 'number';
        const lists = this.arrays && this.chance(0.6) ? Array.from({ length: this.chance(0.3) ? 2 : 1 }, () => this.fresh('x')) : [];
        const types = arrays.map(() => this.pick(ARRAYS));
        arrays.forEach((a, k) => this.arrayTypes.set(a, types[k]!));
        this.hasLoop = false;
        const sc: Scope = { reads: [...nums], writes: [], counters: [], arrays, texts: [...texts], textWrites: [], lists: [...lists], listWrites: [], loop: null, depth: 0 };
        // The body's own statements in this scope, so its locals reach the return.
        const body: string[] = [];
        for (let k = 2 + Math.floor(this.r() * 5); k > 0; k--) body.push(...this.stmt(sc));
        const ret = this.answer(sc);
        const params = [...nums.map((p) => `${p}: number`), ...arrays.map((a, k) => `${a}: ${types[k]}`), ...texts.map((t) => `${t}: string`),
            ...lists.map((l) => `${l}: number[]`)];
        this.fns.push({ name, params: [...nums.map(() => 'number'), ...types, ...texts.map(() => 'string'), ...lists.map(() => 'number[]')], ret: this.ret, loops: this.hasLoop });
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
        const g = new Generator(stream(Math.floor(r() * 2 ** 31)));
        const count = 1 + Math.floor(r() * 3);
        for (let k = 0; k < count; k++) {
            const f = g.fn(`f${p}_`);
            parts.push(f.source);
            names.push(f.name);
        }
    }
    return { source: `${parts.join('\n\n')}\n`, names };
}
