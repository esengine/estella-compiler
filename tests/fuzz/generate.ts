// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    generate.ts — random programs in the language layer, for fuzz.test.ts.
 *
 * @details Every program ends: each loop is bounded by its own header (a counter
 *          its body never writes, between clamped ends), a `continue` stands
 *          only where it still takes a loop's step, and a call inside a loop
 *          reaches only a function without loops. The same seed gives the same
 *          source, so a failure names a seed that reproduces it.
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
const ARRAYS = ['Float64Array', 'Float32Array', 'Int32Array', 'Uint32Array', 'Int16Array', 'Uint16Array',
    'Int8Array', 'Uint8Array', 'Uint8ClampedArray'];

interface Fn {
    readonly name: string;
    readonly params: readonly ('number' | string)[];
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
    /** 'for' where a `continue` takes the step; 'while' where it would skip it; null outside loops. */
    readonly loop: 'for' | 'while' | null;
    readonly depth: number;
}

class Generator {
    private next = 0;
    private readonly fns: Fn[] = [];
    private hasLoop = false;

    constructor(private readonly r: () => number) {}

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
        if (roll < 0.55) return `(${this.expr(sc, depth + 1)} ${this.pick(BITS)} ${this.expr(sc, depth + 1)})`;
        if (roll < 0.62) return `Math.${this.pick(MATH1)}(${this.expr(sc, depth + 1)})`;
        if (roll < 0.68) return `Math.${this.pick(MATH2)}(${this.expr(sc, depth + 1)}, ${this.expr(sc, depth + 1)})`;
        if (roll < 0.72) return `(${this.cond(sc, depth + 1)} ? ${this.expr(sc, depth + 1)} : ${this.expr(sc, depth + 1)})`;
        if (roll < 0.75) return `(${this.pick(['-', '~'])}(${this.expr(sc, depth + 1)}))`;
        if (roll < 0.88 && sc.arrays.length > 0) {
            const a = this.pick(sc.arrays);
            return this.chance(0.2) ? `${a}.length` : `${a}[${this.index(sc)}]`;
        }
        const callable = this.fns.filter((f) => !(sc.loop && f.loops));
        if (callable.length > 0 && this.chance(0.5)) return this.call(sc, this.pick(callable), depth);
        return `(${this.expr(sc, depth + 1)} ${this.pick(ARITH)} ${this.expr(sc, depth + 1)})`;
    }

    private call(sc: Scope, f: Fn, depth: number): string {
        const args = f.params.map((t) => {
            if (t === 'number') return this.expr(sc, depth + 1);
            const same = sc.arrays.filter((a) => this.arrayTypes.get(a) === t);
            return same.length > 0 ? this.pick(same) : null;
        });
        if (args.some((a) => a === null)) return this.pick(LITERALS);
        return `${f.name}(${args.join(', ')})`;
    }

    private readonly arrayTypes = new Map<string, string>();

    cond(sc: Scope, depth: number): string {
        const roll = this.r();
        if (depth < 3 && roll < 0.15) return `(${this.cond(sc, depth + 1)} ${this.pick(['&&', '||'])} ${this.cond(sc, depth + 1)})`;
        if (depth < 3 && roll < 0.2) return `!(${this.cond(sc, depth + 1)})`;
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
        const inner: Scope = { ...sc, reads: [...sc.reads], writes: [...sc.writes] };
        for (let k = 0; k < n; k++) out.push(...this.stmt(inner));
        return out;
    }

    private stmt(sc: Scope): string[] {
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
        if (roll < 0.75) return [`if (${this.cond(sc, 0)}) return ${this.expr(sc, 0)};`];
        if (roll < 0.9 && sc.depth < 2 && sc.counters.length < 2) return this.loop(sc);
        return [`${this.pick(sc.writes)} = ${this.expr(sc, 0)};`];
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
        const types = arrays.map(() => this.pick(ARRAYS));
        arrays.forEach((a, k) => this.arrayTypes.set(a, types[k]!));
        this.hasLoop = false;
        const sc: Scope = { reads: [...nums], writes: [], counters: [], arrays, loop: null, depth: 0 };
        // The body's own statements in this scope, so its locals reach the return.
        const body: string[] = [];
        for (let k = 2 + Math.floor(this.r() * 5); k > 0; k--) body.push(...this.stmt(sc));
        const ret = this.expr(sc, 0);
        const params = [...nums.map((p) => `${p}: number`), ...arrays.map((a, k) => `${a}: ${types[k]}`)];
        this.fns.push({ name, params: [...nums.map(() => 'number'), ...types], loops: this.hasLoop });
        const lines = [`export function ${name}(${params.join(', ')}): number {`, ...body.map((l) => `    ${l}`),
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
