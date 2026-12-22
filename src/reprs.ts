// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    reprs.ts
 * @brief   Representation inference: which C type each number is computed in.
 *
 * @details A JS number is a double, but most numbers a program makes are whole and small, and some operators
 *          make nothing else: `a | b` is a 32-bit integer whatever its operands were. Each numeric expression
 *          gets the representation it is computed in:
 *
 *            i32  an int32_t: what `|`, `&`, `^`, `<<`, `>>`, Math.imul and Math.clz32 give, and an element of
 *                 an integer array the analysis proves is there
 *            u32  a uint32_t: what `>>>` gives
 *            i64  an int64_t: a whole number within 2^53, never NaN or -0, where it and the double are the same
 *                 number (an int64 local, a length, a sum, product or remainder of integers the range analysis
 *                 keeps whole)
 *            f64  a double: everything else
 *
 *          Every representation but f64 holds its value exactly, so the double JS has is a conversion away and
 *          a consumer takes the one it wants: a comparison of two integers compares them as int64, a bitwise
 *          operand takes its 32 bits by a cast where a double needs ToUint32, an index is an int64 already.
 *
 *          The rules are here and nowhere else; the emitter (codegen/) asks `of(e)` and converts at the
 *          edges. How each local is held is decided here too (planLocals): a 32-bit integer, an int64, a double,
 *          or an array element's own type for a local that only carries elements between arrays. What it is computed from: the range analysis over the SSA (ranges.ts, by facts.ts), and how
 *          the emitter holds each local, which is the emitter's to say (an int64 local, a double, a float an
 *          array element is moved in as).
 */
import { bodiesOf, partsOf, type ArrayElem, type EirFn, type Expr, type Place, type Stmt } from './eir';
import { gone, type Range } from './ranges';

export type Repr = 'f64' | 'i64' | 'i32' | 'u32';

/** Whether `r` is one of the integer representations. */
export const isInt = (r: Repr): boolean => r !== 'f64';

/** The C type a representation is held in. */
export const C_TYPE: Readonly<Record<Repr, string>> = { f64: 'double', i64: 'int64_t', i32: 'int32_t', u32: 'uint32_t' };

/** A whole number within 2^53, never NaN, -0 or an outside read: an int64 holds it exactly. */
export function wholeRange(r: Range): boolean {
    return !r.frac && !r.nan && !r.negz && !gone(r) && r.lo >= -(2 ** 53) && r.hi <= 2 ** 53;
}

/** A whole-number constant an int64 holds exactly, as JS has it (not -0). */
export function wholeConst(v: number): boolean {
    return Number.isInteger(v) && Math.abs(v) <= 2 ** 53 && !Object.is(v, -0);
}

/** Whether the double `x + y` is the exact sum and within 2^53, where an int64 sum is the same number. */
function exactSum(x: number, y: number): boolean {
    const t = x + y;
    return Math.abs(t) <= 2 ** 53 && t - x === y && t - y === x;
}

/** Whether a 32-bit representation holds every value of `r`: i32 first, u32 for what only it holds. */
function narrow(r: Range): Repr | null {
    if (r.lo >= -(2 ** 31) && r.hi <= 2 ** 31 - 1) return 'i32';
    if (r.lo >= 0 && r.hi <= 2 ** 32 - 1) return 'u32';
    return null;
}

/** The bitwise operators: their result is a 32-bit integer whatever their operands are. */
const SIGNED32: ReadonlySet<string> = new Set(['|', '&', '^', '<<', '>>']);

/** What representations are computed from. */
export interface ReprInputs {
    /** What `e` can be wherever it runs, or null where it never does. */
    range(e: Expr): Range | null;
    /** How the emitter holds a local: i64 or f64 (or anything not a number, as f64). */
    local(id: number): Repr;
    /**
     * Whether evaluating `e` may write memory (a call, an array pushed): two operands are then taken in JS's
     * order, as doubles held in temps, and a sum of them is a double's.
     */
    effects(e: Expr): boolean;
    /** The element type of the array a place holds, or null. */
    elem(arr: Place): ArrayElem | null;
    /** Whether every access by this index is proved inside its array (facts.ts insideIndex). */
    inside(index: Expr): boolean;
}

/** The representation of each numeric expression of one function, as the emitter holds its locals. */
export class Reprs {
    private readonly memo = new Map<Expr, Repr>();

    constructor(private readonly inputs: ReprInputs) {}

    of(e: Expr): Repr {
        let r = this.memo.get(e);
        if (r === undefined) { r = this.infer(e); this.memo.set(e, r); }
        return r;
    }

    /** `e` as an integer: its representation, or null for a double. */
    int(e: Expr): Repr | null {
        const r = this.of(e);
        return isInt(r) ? r : null;
    }

    private infer(e: Expr): Repr {
        if (e.type.k !== 'f64') return 'f64';
        switch (e.e) {
            case 'const': return typeof e.value === 'number' && wholeConst(e.value) ? 'i64' : 'f64';
            case 'read': return e.place.p === 'local' ? this.inputs.local(e.place.id) : 'f64';
            case 'len': return 'i64';
            // Of a string, an array or a typed array held as a value: a uint32_t in each.
            case 'strop': return e.op === 'charCodeAt' && this.inputs.inside(e.args[1]!) ? 'i32' : e.op === 'length' ? 'i64' : 'f64';
            case 'lop': case 'bop': return e.op === 'length' ? 'i64' : 'f64';
            case 'index': {
                // An element of an integer array, where the access is proved inside (no undefined, which is NaN):
                // the element's own integer, widened to 32 bits.
                // The access's own proof, not the element's range: a speculating copy may take that range as
                // assumed (facts.ts), and a guard checks only what the read gives, which the zero standing for a
                // missing element would already have lost.
                const elem = this.inputs.elem(e.arr);
                if (!elem || elem === 'f64' || elem === 'f32' || !this.inputs.inside(e.index)) return 'f64';
                return elem === 'u32' ? 'u32' : 'i32';
            }
            case 'bin':
                if (SIGNED32.has(e.op)) return 'i32';
                if (e.op === '>>>') return 'u32';
                if (e.op === '+' || e.op === '-' || e.op === '*' || e.op === '%') return this.arithmetic(e, e.l, e.r);
                return 'f64';
            case 'neg': return this.arithmetic(e, e.v, null);
            case 'call':
                if (e.target.k === 'math' && (e.target.fn === 'imul' || e.target.fn === 'clz32')) return 'i32';
                return 'f64';
            default: return 'f64';
        }
    }

    /**
     * `+`, `-`, `*`, `%` and negation of integers, in int64, where the range analysis keeps the result whole within
     * 2^53 and never -0: there the int64 sum is the double one. A result's range may be one a speculation's guard
     * assumed (facts.ts), which a guard checks only after it is computed: what could trap or overflow on the way
     * is ruled out by the operands' ranges (C's `%` is JS's for a divisor not 0 and a dividend not negative).
     */
    private arithmetic(e: Expr, l: Expr, r: Expr | null): Repr {
        const range = this.inputs.range(e);
        if (!range || !wholeRange(range)) return 'f64';
        if (!this.int(l) || (r && !this.int(r))) return 'f64';
        if (r && (this.inputs.effects(l) || this.inputs.effects(r))) return 'f64';
        // The operands' own ranges, never the result's alone, which may be assumed: a product's factors keep it
        // inside int64, and a remainder's divisor is not 0 (C traps) and its dividend not negative (JS's -0).
        if (e.e === 'bin' && e.op === '*') {
            const most = (x: Expr): number => {
                const xr = this.inputs.range(x);
                return xr ? Math.max(Math.abs(xr.lo), Math.abs(xr.hi)) : Infinity;
            };
            if (!(most(l) * most(r!) <= 2 ** 53)) return 'f64';
        }
        if (e.e === 'bin' && e.op === '%') {
            const [dividend, divisor] = [this.inputs.range(l), this.inputs.range(r!)];
            if (!dividend || !divisor || dividend.lo < 0 || divisor.nan || (divisor.lo <= 0 && divisor.hi >= 0)) return 'f64';
        }
        // A sum's range is the doubles', and a double past 2^53 rounds (-1 - 2^53 is -2^53): the int64 sum is JS's
        // only where the operands' extreme sums are themselves exact, so every sum between them is.
        if (e.e === 'bin' && (e.op === '+' || e.op === '-')) {
            const [a, b] = [this.inputs.range(l), this.inputs.range(r!)];
            if (!a || !b) return 'f64';
            const [blo, bhi] = e.op === '+' ? [b.lo, b.hi] : [-b.hi, -b.lo];
            if (!exactSum(a.lo, blo) || !exactSum(a.hi, bhi)) return 'f64';
        }
        return this.fits32(e, l, r) ? 'i32' : 'i64';
    }

    /**
     * Whether an integer `+`, `-`, `*`, `%` or negation is computed in int32: each operand an integer an int32 holds,
     * and every result the operands' own ranges allow inside int32 too, so C's `int` arithmetic has nothing to
     * overflow. A counter bounded by a 32-bit limit then stays a 32-bit local (planLocals), which a vectorising
     * compiler converts to a double four at a time where an int64 is converted one by one.
     */
    private fits32(e: Expr, l: Expr, r: Expr | null): boolean {
        const inside = (lo: number, hi: number): boolean => lo >= -(2 ** 31) && hi <= 2 ** 31 - 1;
        const operand = (x: Expr): Range | null => {
            const xr = this.inputs.range(x);
            return xr && isInt(this.of(x)) && inside(xr.lo, xr.hi) ? xr : null;
        };
        const a = operand(l);
        const b = r ? operand(r) : null;
        if (!a || (r && !b)) return false;
        if (e.e === 'neg') return inside(-a.hi, -a.lo);
        if (e.e !== 'bin') return false;
        switch (e.op) {
            case '+': return inside(a.lo + b!.lo, a.hi + b!.hi);
            case '-': return inside(a.lo - b!.hi, a.hi - b!.lo);
            case '*': {
                const corners = [a.lo * b!.lo, a.lo * b!.hi, a.hi * b!.lo, a.hi * b!.hi];
                return inside(Math.min(...corners), Math.max(...corners));
            }
            // A dividend not negative and a divisor not 0 (arithmetic): the remainder is below the dividend.
            case '%': return true;
            default: return false;
        }
    }
}

/**
 * How the emitter holds a local: as a representation, or `raw`, as an array element's own C type (a float, a
 * uint8_t), for a local that only carries elements between arrays of that type: an element that is not there is
 * then the zero a store of NaN would make, and no double is made between the load and the store.
 */
export type Held = Repr | { readonly raw: ArrayElem };

/** What a plan of a function's locals is made from: the analysis's facts, and what reprs.ts asks of the emitter. */
export interface HeldInputs {
    range(e: Expr): Range | null;
    localRange(id: number): Range | null;
    /** The locals every value of which an int64 holds exactly (facts.ts). */
    readonly intLocals: ReadonlySet<number>;
    effects(e: Expr): boolean;
    elem(arr: Place): ArrayElem | null;
    inside(index: Expr): boolean;
    /** Writes a guard checks before storing (a region's fast copy): the store converts there, whatever the value is. */
    readonly guarded?: ReadonlySet<Stmt> | undefined;
}

/**
 * Each local's storage. A whole local (facts.ts) is an int32 when it fits and every value written to it is a 32-bit
 * integer already (a guarded write converts anyway, so it demotes nothing), else an int64; found by demoting from
 * 32 bits until nothing changes.
 */
export function planLocals(fn: EirFn, inputs: HeldInputs): Map<number, Held> {
    const elemOf = (id: number): ArrayElem | null => inputs.elem({ p: 'local', id });
    const out = new Map<number, Held>();
    for (const [id, elem] of carriers(fn.body, elemOf)) out.set(id, { raw: elem });
    const written = new Map<number, Expr[]>();
    const scan = (list: readonly Stmt[]): void => {
        for (const s of list) {
            if (inputs.guarded?.has(s)) continue;
            if (s.s === 'let') written.set(s.id, [...(written.get(s.id) ?? []), s.value]);
            else if (s.s === 'assign' && s.target.p === 'local') written.set(s.target.id, [...(written.get(s.target.id) ?? []), s.value]);
            else bodiesOf(s).forEach(scan);
        }
    };
    scan(fn.body);
    const held = new Map<number, Repr>();
    for (const id of inputs.intLocals) {
        if (out.has(id)) continue;
        const r = inputs.localRange(id);
        held.set(id, (r && narrow(r)) ?? 'i64');
    }
    for (let changed = true; changed;) {
        changed = false;
        const reprs = new Reprs({ ...inputs, local: (id) => held.get(id) ?? 'f64' });
        for (const [id, repr] of held) {
            if (repr === 'i64') continue;
            const thirtyTwo = (written.get(id) ?? []).every((w) => {
                if (w.e === 'const') return true;
                const wr = reprs.of(w);
                return wr === 'i32' || wr === 'u32';
            });
            if (!thirtyTwo) { held.set(id, 'i64'); changed = true; }
        }
    }
    for (const [id, repr] of held) out.set(id, repr);
    return out;
}

/**
 * Locals given only elements of arrays of one type and read only as values
 * stored into such arrays: held as that element's C type, since a double and
 * back gives the same bits. `elemOf` names an array local's element type.
 */
function carriers(
    body: readonly Stmt[],
    elemOf: (id: number) => ArrayElem | null,
): Map<number, ArrayElem> {
    const given = new Map<number, ArrayElem | false>();
    const readElsewhere = new Set<number>();
    const storedAs = new Map<number, ArrayElem | false>();
    const give = (id: number, e: Expr): void => {
        const elem = e.e === 'index' && e.arr.p === 'local' ? elemOf(e.arr.id) : null;
        const was = given.get(id);
        given.set(id, elem !== null && (was === undefined || was === elem) ? elem : false);
    };
    const expr = (e: Expr): void => {
        switch (e.e) {
            case 'read': if (e.place.p === 'local') readElsewhere.add(e.place.id); break;
            case 'index': expr(e.index); break;
            case 'bin': case 'logic': expr(e.l); expr(e.r); break;
            case 'neg': case 'not': expr(e.v); break;
            case 'select': expr(e.cond); expr(e.then); expr(e.otherwise); break;
            case 'as': case 'isnil': case 'nileq': case 'bind': case 'needs': case 'seq': case 'view': case 'cast': case 'mix': case 'pick': case 'is': case 'mop': case 'bop': partsOf(e).forEach(expr); break;
            case 'call': case 'strop': case 'lop': case 'cop': case 'oop': e.args.forEach(expr); break;
            case 'object': e.fields.forEach(([, f]) => expr(f)); break;
            default: break;
        }
    };
    const stmts = (list: readonly Stmt[]): void => {
        for (const s of list) {
            switch (s.s) {
                case 'let': give(s.id, s.value); expr(s.value); break;
                case 'assign':
                    if (s.target.p === 'local') give(s.target.id, s.value);
                    else readElsewhere.add(-1);
                    expr(s.value);
                    break;
                case 'random': given.set(s.id, false); break;
                case 'store': {
                    expr(s.index);
                    const v = s.value;
                    if (v.e === 'read' && v.place.p === 'local' && s.arr.p === 'local') {
                        const elem = elemOf(s.arr.id);
                        const was = storedAs.get(v.place.id);
                        storedAs.set(v.place.id, elem !== null && (was === undefined || was === elem) ? elem : false);
                    } else {
                        expr(v);
                    }
                    break;
                }
                case 'do': expr(s.value); break;
                case 'return': if (s.value) expr(s.value); break;
                case 'emit': s.args.forEach(expr); break;
                case 'if': expr(s.cond); stmts(s.then); stmts(s.otherwise); break;
                case 'while': expr(s.cond); stmts(s.body); break;
                case 'throw': expr(s.value); break;
                case 'try': case 'block': bodiesOf(s).forEach(stmts); break;
                case 'rowLoop': stmts(s.body); break;
                default: break;
            }
        }
    };
    stmts(body);
    const out = new Map<number, ArrayElem>();
    for (const [id, elem] of given) {
        if (elem && !readElsewhere.has(id) && storedAs.get(id) === elem) out.set(id, elem);
    }
    return out;
}
