// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    ranges.ts
 * @brief   What each number in a module function's SSA can be.
 *
 * @details For every value: an interval holding each of its non-NaN values,
 *          and whether it may be a non-integer, NaN, -0, or a read from outside
 *          an array (JS's undefined). Abstract interpretation over the SSA in
 *          reverse post-order until nothing changes; a loop header's phi that
 *          keeps growing is widened to the next of a few fixed bounds, so the
 *          fixpoint is reached. A `pi` narrows its value by the comparison it
 *          was taken under.
 *
 *          Every bound is sound under rounding: a result that is not exact is
 *          moved one double outward. tests/ranges.test.ts checks each value a
 *          run of random programs makes against what this says it can be.
 */
import type { ArrayElem, BinOp, EirType, MathFn } from './eir';
import type { SsaFn, SsaInst, ValueId } from './ssa';

export interface Range {
    /** Every non-NaN value v has lo <= v <= hi; an empty interval when lo > hi. */
    readonly lo: number;
    readonly hi: number;
    /** Some value may be finite and not a whole number. */
    readonly frac: boolean;
    readonly nan: boolean;
    readonly negz: boolean;
    /** Some value may be a read from outside an array: NaN here, undefined in JS. */
    readonly undef: boolean;
    /** Some value may be null: 0 where it is read as a number (`as`). Absent is false. */
    readonly nul?: boolean;
    /** Upper bounds against arrays: every non-NaN value v has v <= length(arr) + off. */
    readonly bounds?: readonly Bound[];
}

/** `v <= length(arr) + off`, `arr` the SSA value of a typed array. */
export interface Bound {
    readonly arr: ValueId;
    readonly off: number;
}

/** Each array in either list, at its least offset: what holds if either list does. */
function meetBounds(a: readonly Bound[] = [], b: readonly Bound[] = []): Bound[] {
    const out = new Map<ValueId, number>();
    for (const x of [...a, ...b]) out.set(x.arr, Math.min(out.get(x.arr) ?? Infinity, x.off));
    return [...out].map(([arr, off]) => ({ arr, off }));
}

/** The arrays in both lists, at the greater offset: what holds if both do. */
function joinBounds(a: readonly Bound[] = [], b: readonly Bound[] = []): Bound[] {
    return a.flatMap((x) => {
        const y = b.find((z) => z.arr === x.arr);
        return y ? [{ arr: x.arr, off: Math.max(x.off, y.off) }] : [];
    });
}

const shift = (bs: readonly Bound[] | undefined, c: number): Bound[] => (bs ?? []).map((x) => ({ arr: x.arr, off: x.off + c }));

/** Whether every value of `index` names an element of `arr`: whole, never NaN, from 0 to length - 1. */
export function insideArray(index: Range, arr: ValueId): boolean {
    return !index.frac && !index.nan && !gone(index) && index.lo >= 0
        && (index.bounds ?? []).some((b) => b.arr === arr && b.off <= -1);
}

/** Whether some value may be nothing, undefined or null. */
export const gone = (r: Range): boolean => r.undef || r.nul === true;

/** What a value of type `t` may be of nothing, by its type alone. */
const byType = (t: EirType): { undef: boolean; nul: boolean } => ({ undef: ((t.nil ?? 0) & 1) !== 0, nul: ((t.nil ?? 0) & 2) !== 0 });

/** A string or an object: a value that is undefined as itself (ES_STR_UNDEF, ES_UNDEF), not as a NaN. */
const mayBeUndefined = (t: { k: string }): boolean => t.k === 'string' || t.k === 'obj';

export const TOP: Range = { lo: -Infinity, hi: Infinity, frac: true, nan: true, negz: true, undef: false };
const NONE: Range = { lo: Infinity, hi: -Infinity, frac: false, nan: false, negz: false, undef: false };
const INT32: Range = { lo: -2147483648, hi: 2147483647, frac: false, nan: false, negz: false, undef: false };

function exact(v: number): Range {
    if (Number.isNaN(v)) return { ...NONE, nan: true };
    return { lo: v, hi: v, frac: Number.isFinite(v) && !Number.isInteger(v), nan: false, negz: Object.is(v, -0), undef: false };
}

function interval(lo: number, hi: number, rest: Partial<Range> = {}): Range {
    return { lo, hi, frac: false, nan: false, negz: false, undef: false, ...rest };
}

const empty = (r: Range): boolean => r.lo > r.hi;

/** No value at all: what a join starts from. */
const bottom = (r: Range): boolean => r.lo > r.hi && !r.nan && !gone(r) && !r.negz && !r.frac;

export function join(a: Range, b: Range): Range {
    if (bottom(a)) return b;
    if (bottom(b)) return a;
    return {
        lo: Math.min(a.lo, b.lo), hi: Math.max(a.hi, b.hi),
        frac: a.frac || b.frac, nan: a.nan || b.nan, negz: a.negz || b.negz, undef: a.undef || b.undef, ...(a.nul || b.nul ? { nul: true } : {}),
        bounds: joinBounds(a.bounds, b.bounds),
    };
}

function same(a: Range, b: Range): boolean {
    return Object.is(a.lo, b.lo) && Object.is(a.hi, b.hi) && a.frac === b.frac && a.nan === b.nan
        && a.negz === b.negz && a.undef === b.undef && (a.nul === true) === (b.nul === true)
        && JSON.stringify(a.bounds ?? []) === JSON.stringify(b.bounds ?? []);
}

// --- one double outward --------------------------------------------------------

const F64 = new Float64Array(1);
const U64 = new BigUint64Array(F64.buffer);

function nextUp(x: number): number {
    if (Number.isNaN(x) || x === Infinity) return x;
    if (x === 0) return Number.MIN_VALUE;
    F64[0] = x;
    U64[0] = x > 0 ? U64[0]! + 1n : U64[0]! - 1n;
    return F64[0]!;
}

function nextDown(x: number): number {
    return -nextUp(-x);
}

/** A computed bound: exact when it is a whole number within 2^53 made from whole numbers, else moved out. */
function down(x: number, exactInputs: boolean): number {
    if (Number.isNaN(x)) return -Infinity;
    return exactInputs && Number.isInteger(x) && Math.abs(x) <= 2 ** 53 ? x : nextDown(x);
}

function up(x: number, exactInputs: boolean): number {
    if (Number.isNaN(x)) return Infinity;
    return exactInputs && Number.isInteger(x) && Math.abs(x) <= 2 ** 53 ? x : nextUp(x);
}

const mayZero = (r: Range): boolean => r.negz || (r.lo <= 0 && r.hi >= 0);
const hasInf = (r: Range): boolean => r.lo === -Infinity || r.hi === Infinity;
const ints = (a: Range, b: Range): boolean => !a.frac && !b.frac;

// --- arithmetic ------------------------------------------------------------------

function neg(a: Range): Range {
    return { lo: -a.hi, hi: -a.lo, frac: a.frac, nan: a.nan, negz: a.lo <= 0 && a.hi >= 0 && !empty(a), undef: false };
}

function add(a: Range, b: Range): Range {
    if (empty(a) || empty(b)) return { ...NONE, nan: a.nan || b.nan || empty(a) || empty(b) };
    const e = ints(a, b);
    return {
        lo: down(a.lo + b.lo, e), hi: up(a.hi + b.hi, e), frac: a.frac || b.frac,
        nan: a.nan || b.nan || (a.hi === Infinity && b.lo === -Infinity) || (a.lo === -Infinity && b.hi === Infinity),
        // -0 + -0 is the only sum that is -0.
        negz: a.negz && b.negz, undef: false,
        // A bound moves with a whole constant added.
        bounds: [...(constant(b) !== null ? shift(a.bounds, constant(b)!) : []),
            ...(constant(a) !== null ? shift(b.bounds, constant(a)!) : [])],
    };
}

/** The one whole number a range is, or null. */
function constant(r: Range): number | null {
    return r.lo === r.hi && Number.isInteger(r.lo) && !r.nan && !gone(r) ? r.lo : null;
}

function mul(a: Range, b: Range): Range {
    if (empty(a) || empty(b)) return { ...NONE, nan: true };
    const e = ints(a, b);
    const corners = [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi];
    const infZero = (hasInf(a) && mayZero(b)) || (hasInf(b) && mayZero(a));
    const lo = corners.some(Number.isNaN) ? -Infinity : Math.min(...corners);
    const hi = corners.some(Number.isNaN) ? Infinity : Math.max(...corners);
    // Of whole numbers a product is -0 only as a zero times one below it, or of a -0. A fraction's may underflow to it.
    const whole = !a.frac && !b.frac;
    const negz = whole ? a.negz || b.negz || (mayZero(a) && b.lo < 0) || (mayZero(b) && a.lo < 0) : !(a.lo >= 0 && !a.negz && b.lo >= 0 && !b.negz);
    return {
        lo: down(Math.min(lo, mayZero(a) || mayZero(b) ? 0 : lo), e),
        hi: up(Math.max(hi, mayZero(a) || mayZero(b) ? 0 : hi), e),
        frac: a.frac || b.frac, nan: a.nan || b.nan || infZero, negz, undef: false,
    };
}

function div(a: Range, b: Range): Range {
    if (empty(a) || empty(b) || mayZero(b) || hasInf(b)) {
        return { ...TOP, nan: true };
    }
    const corners = [a.lo / b.lo, a.lo / b.hi, a.hi / b.lo, a.hi / b.hi];
    return {
        lo: nextDown(Math.min(...corners)), hi: nextUp(Math.max(...corners)),
        frac: true, nan: a.nan || b.nan, negz: true, undef: false,
    };
}

function rem(a: Range, b: Range): Range {
    // fmod: the dividend's sign, a magnitude below the divisor's and at most the dividend's.
    const nan = a.nan || b.nan || mayZero(b) || hasInf(a) || empty(a) || empty(b);
    if (empty(a) || empty(b)) return { ...NONE, nan: true };
    const m = Math.max(Math.abs(b.lo), Math.abs(b.hi));
    const lo = Math.max(Math.min(0, a.lo), -m);
    const hi = Math.min(Math.max(0, a.hi), m);
    return { lo, hi, frac: a.frac || b.frac, nan, negz: a.negz || a.lo < 0, undef: false };
}

/** ToInt32 of a range that is already whole numbers in int32 and never NaN: itself. */
function asInt32(a: Range): Range | null {
    return !a.frac && !a.nan && a.lo >= -2147483648 && a.hi <= 2147483647 ? { ...a, negz: false, undef: false, nul: false } : null;
}

function bits(op: BinOp, a: Range, b: Range): Range {
    const x = asInt32(a);
    const y = asInt32(b);
    if (op === '>>>') {
        if (x && x.lo >= 0 && y && y.lo === y.hi) return interval(Math.floor(x.lo / 2 ** (y.lo & 31)), Math.floor(x.hi / 2 ** (y.lo & 31)));
        return interval(0, 4294967295);
    }
    if (op === '&') {
        // A non-negative int32 operand bounds the result.
        const n = [x, y].filter((r): r is Range => r !== null && r.lo >= 0).map((r) => r.hi);
        if (n.length > 0) return interval(0, Math.min(...n));
    }
    if (op === '>>' && x && y && y.lo === y.hi) {
        const s = 2 ** (y.lo & 31);
        return interval(Math.floor(x.lo / s), Math.floor(x.hi / s));
    }
    if ((op === '|' || op === '^') && x && y && x.lo >= 0 && y.lo >= 0) {
        // Below the next power of two of the larger.
        const top = 2 ** Math.ceil(Math.log2(Math.max(x.hi, y.hi) + 1)) - 1;
        return interval(0, Math.min(top, 2147483647));
    }
    return INT32;
}

function math(fn: MathFn, args: readonly Range[]): Range {
    const a = args[0]!;
    const monotone = (f: (x: number) => number, frac: boolean, negz: boolean): Range => (empty(a)
        ? { ...NONE, nan: a.nan }
        : { lo: f(a.lo), hi: f(a.hi), frac, nan: a.nan, negz, undef: false });
    switch (fn) {
        case 'abs': {
            if (empty(a)) return { ...NONE, nan: a.nan };
            const lo = a.lo <= 0 && a.hi >= 0 ? 0 : Math.min(Math.abs(a.lo), Math.abs(a.hi));
            return { lo, hi: Math.max(Math.abs(a.lo), Math.abs(a.hi)), frac: a.frac, nan: a.nan, negz: false, undef: false };
        }
        case 'floor': return monotone(Math.floor, false, a.negz);
        case 'ceil': return monotone(Math.ceil, false, a.negz || a.lo < 0);
        case 'round': return monotone(Math.round, false, a.negz || a.lo < 0);
        case 'trunc': return monotone(Math.trunc, false, a.negz || a.lo < 0);
        // A negative fraction too small for a float underflows to -0.
        case 'fround': return monotone(Math.fround, a.frac, a.negz || (a.frac && a.lo < 0));
        case 'sqrt': {
            if (empty(a)) return { ...NONE, nan: a.nan };
            return { lo: Math.sqrt(Math.max(a.lo, 0)), hi: Math.sqrt(a.hi), frac: true, nan: a.nan || a.lo < 0, negz: a.negz, undef: false };
        }
        case 'sign': return { lo: a.lo < 0 ? -1 : 0, hi: a.hi > 0 ? 1 : 0, frac: false, nan: a.nan, negz: a.negz, undef: false };
        case 'min': case 'max': {
            const b = args[1]!;
            const pick = fn === 'min' ? Math.min : Math.max;
            if (empty(a) || empty(b)) return { ...NONE, nan: true };
            return {
                lo: pick(a.lo, b.lo), hi: pick(a.hi, b.hi), frac: a.frac || b.frac, nan: a.nan || b.nan, negz: a.negz || b.negz, undef: false,
                // The least is below each one's bound; the greatest below both.
                bounds: fn === 'min' ? meetBounds(a.bounds, b.bounds) : joinBounds(a.bounds, b.bounds),
            };
        }
        case 'imul': return INT32;
        case 'clz32': return interval(0, 32);
        case 'sin': case 'cos': return { lo: -1, hi: 1, frac: true, nan: true, negz: true, undef: false };
        // Asked of JS (eir.ts JS_MATH): what no implementation's answer is outside of.
        case 'js.exp': case 'js.hypot': case 'js.cosh': case 'js.acosh': return { ...TOP, lo: 0 };
        default: return TOP;
    }
}

const LOADS: Record<string, Range> = {
    f64: { ...TOP }, f32: { ...TOP },
    i32: INT32, u32: interval(0, 4294967295), i16: interval(-32768, 32767), u16: interval(0, 65535),
    i8: interval(-128, 127), u8: interval(0, 255), u8c: interval(0, 255),
};

/**
 * `v` on the side of a branch where `v op w` (or `w op v`) was `truth`. A true
 * ordering or `===` saw two non-NaN values, so v's NaN and undefined go and its
 * interval narrows by w's. A false one narrows v's non-NaN values only when w
 * cannot be NaN, and leaves v's NaN: that alone makes it false.
 */
function narrow(v: Range, op: BinOp, w: Range, vLeft: boolean, truth: boolean): Range {
    const flip: Record<string, BinOp> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=' };
    const negate: Record<string, BinOp> = { '<': '>=', '<=': '>', '>': '<=', '>=': '<' };
    const o = vLeft ? op : (flip[op] ?? op);
    if (truth) {
        if (o === '!=') return v;
        return narrowTo(v, o, w, false, false);
    }
    if (o === '==') return v;
    if (o === '!=') return narrowTo(v, '==', w, false, false);
    if (w.nan) return v;
    return narrowTo(v, negate[o]!, w, v.nan, v.undef);
}

function narrowTo(v: Range, o: BinOp, w: Range, nan: boolean, undef: boolean): Range {
    // A whole-number v below 2.5 is at most 2.
    const whole = !v.frac;
    let { lo, hi } = v;
    let bounds: readonly Bound[] = v.bounds ?? [];
    switch (o) {
        case '<':
            hi = Math.min(hi, whole ? Math.ceil(w.hi) - 1 : nextDown(w.hi));
            // Below a whole bound, a whole number is at most one less.
            if (whole) bounds = meetBounds(bounds, shift(w.bounds, -1));
            break;
        case '<=': hi = Math.min(hi, whole ? Math.floor(w.hi) : w.hi); bounds = meetBounds(bounds, w.bounds); break;
        case '>': lo = Math.max(lo, whole ? Math.floor(w.lo) + 1 : nextUp(w.lo)); break;
        case '>=': lo = Math.max(lo, whole ? Math.ceil(w.lo) : w.lo); break;
        case '==':
            return {
                lo: Math.max(lo, w.lo), hi: Math.min(hi, w.hi), frac: v.frac && w.frac, nan, negz: v.negz && mayZero(w), undef,
                bounds: meetBounds(v.bounds, w.bounds),
            };
        default: return v;
    }
    return { ...v, lo, hi, nan, undef, bounds };
}

// --- the analysis ---------------------------------------------------------------

export interface Ranges {
    of(id: ValueId): Range;
    /** Assumed values the analysis alone did not prove: what a guard must check. */
    readonly assumed: ReadonlySet<ValueId>;
    /** What the function may return: the join of its returns. */
    readonly returns: Range;
    /** Blocks some path from the entry reaches. */
    readonly reachable: ReadonlySet<number>;
    /** What the analysis took the function's callers to pass, and the module to hold: a region reads it again. */
    readonly paramUndef: (index: number) => boolean;
    readonly strings: ReadonlySet<string>;
    readonly open: boolean;
}

const WIDEN = [-(2 ** 53), -4294967296, -2147483648, -1, 0, 1, 2147483647, 4294967295, 2 ** 53];

function widen(old: Range, now: Range): Range {
    const lo = now.lo < old.lo ? ([...WIDEN].reverse().find((t) => t <= now.lo) ?? -Infinity) : now.lo;
    const hi = now.hi > old.hi ? (WIDEN.find((t) => t >= now.hi) ?? Infinity) : now.hi;
    // A bound whose offset grew is dropped, so the offsets cannot climb for ever.
    const bounds = (now.bounds ?? []).filter((b) => (old.bounds ?? []).some((o) => o.arr === b.arr && o.off >= b.off));
    return { ...now, lo, hi, bounds };
}

/**
 * The range of every value in `f`. `callee` gives what a called function may
 * return; a module's functions are analysed callee first.
 */
export function analyzeRanges(
    f: SsaFn,
    callee: (name: string) => Range = () => ({ ...TOP, undef: true }),
    /** Whether some call passes the parameter a read from outside an array; JS passes it on as undefined. */
    paramUndef: (index: number) => boolean = () => false,
    /** Values taken to be whole numbers within their bounds, never NaN or -0: each one a check makes so. */
    assume: ReadonlyMap<ValueId, Bounds> = new Map(),
    /** The fields (`Shape.name`) some function of the module may store an undefined string in. */
    strings: ReadonlySet<string> = new Set(),
    /** Whether something outside the module may call it, and pass it what no call here shows. */
    open = true,
): Ranges {
    const assumed = new Set<ValueId>();
    const ranges = new Map<ValueId, Range>();
    const reachable = new Set<number>();
    const order: number[] = [];
    const seen = new Set<number>();
    const visit = (b: number): void => {
        if (seen.has(b)) return;
        seen.add(b);
        const t = f.blocks[b]!.term!;
        if (t.k === 'jump') visit(t.to);
        if (t.k === 'branch') { visit(t.then); visit(t.otherwise); }
        order.push(b);
    };
    visit(0);
    order.reverse();
    for (const b of order) reachable.add(b);
    const rank = new Map(order.map((b, i) => [b, i]));

    const get = (id: ValueId): Range => ranges.get(id) ?? NONE;
    // Object fields are taken together: a field may hold an outside read if any field was given one.
    let fieldsUndef = false;
    const visits = new Map<ValueId, number>();

    const transfer = (i: SsaInst): Range => {
        const r = plain(i);
        // A value typed as one that may be nothing may be it, but for what an operation made here or a test ruled out.
        if (!i.type.nil || i.op === 'nil' || i.op === 'as' || i.op === 'pi' || i.op === 'phi' || i.op === 'hold' || i.op === 'defined' || (i.op === 'strop' && i.fn === 'at')) return r;
        const t = byType(i.type);
        return { ...r, undef: r.undef || t.undef, nul: r.nul === true || t.nul };
    };
    const plain = (i: SsaInst): Range => {
        const a = i.args.map(get);
        switch (i.op) {
            // A string's or an object's range is only whether it may be undefined (an array's element that was not there).
            // An object a caller outside the module passes may be es_undefined, which no call here shows, and a field
            // of it read unchecked would read no object: always, in a function one may call. A string undefined is a string still.
            case 'param': return i.type.k === 'f64' ? { ...TOP, undef: paramUndef(i.index) }
                : i.type.k === 'obj' ? { ...NONE, undef: open || paramUndef(i.index) } : i.type.k === 'string' ? { ...NONE, undef: paramUndef(i.index) } : NONE;
            case 'const': return typeof i.value === 'number' ? exact(i.value) : NONE;
            case 'dead': return NONE;
            case 'neg': return neg(a[0]!);
            case 'not': return NONE;
            case 'len': return interval(0, 4294967295, { bounds: [{ arr: i.args[0]!, off: 0 }] });
            case 'bin':
                switch (i.bin) {
                    case '+': return add(a[0]!, a[1]!);
                    case '-': return add(a[0]!, neg(a[1]!));
                    case '*': return mul(a[0]!, a[1]!);
                    case '/': return div(a[0]!, a[1]!);
                    case '%': return rem(a[0]!, a[1]!);
                    case '|': case '&': case '^': case '<<': case '>>': case '>>>': return bits(i.bin, a[0]!, a[1]!);
                    default: return NONE;
                }
            case 'math': return math(i.fn, a);
            case 'call': return i.type.k === 'f64' ? callee(i.fn) : mayBeUndefined(i.type) ? { ...NONE, undef: callee(i.fn).undef } : NONE;
            // A typed array has every element below its length: an index proved inside reads one, not undefined.
            case 'load': return insideArray(a[1]!, i.args[0]!) ? { ...LOADS[i.elem]! } : { ...LOADS[i.elem]!, nan: true, undef: true };
            case 'object': case 'text': case 'isnil': case 'nileq': case 'state': return NONE;
            case 'nil': return { ...NONE, undef: i.which === 1, nul: i.which === 2 };
            // Read as plain: a number undefined is NaN and one null 0, each still known not to have been a number.
            case 'as': {
                const v = a[0]!;
                if (i.type.nil || i.type.k !== 'f64' || !gone(v)) return v;
                const n = v.nul ? join({ ...v, undef: false, nul: false }, exact(0)) : v;
                return { ...n, nan: n.nan || v.undef, undef: v.undef, nul: v.nul === true };
            }
            case 'strop':
                // The numbers a string answers: a length or a place, within the
                // uint32_t a C string's length is, or a code unit, NaN outside the string.
                if (i.fn === 'length') return interval(0, 4294967295, { bounds: [{ arr: sameString(f, i.args[0]!), off: 0 }] });
                if (i.fn === 'indexOf' || i.fn === 'lastIndexOf') return interval(-1, 4294967295);
                if (i.fn === 'charCodeAt') return interval(0, 65535, { nan: !insideArray(a[1]!, sameString(f, i.args[0]!)) });
                if (i.fn === 'at') return { ...NONE, undef: !insideArray(a[1]!, sameString(f, i.args[0]!)) };
                return NONE;
            case 'lop':
                // An element may be any number, or a hole or a missing key: undefined.
                // An object's undefined is an object of its own (ES_UNDEF), not a number NaN stands for, but undefined still.
                if (i.fn === 'get' || i.fn === 'pop') return i.type.k === 'f64' ? { ...TOP, undef: true } : mayBeUndefined(i.type) ? { ...NONE, undef: true } : NONE;
                if (i.fn === 'at') return i.type.k === 'f64' ? TOP : { ...NONE, undef: true };
                if (i.fn === 'length') return interval(0, 4294967295);
                if (i.fn === 'push') return interval(0, 4294967295);
                if (i.fn === 'indexOf') return interval(-1, 4294967294);
                return NONE;
            case 'view': return NONE;
            case 'cast': return a[0]!;
            // Held to its type where it comes in, so it is nothing only where that says so.
            case 'host': return i.type.k === 'f64' ? { ...TOP, undef: ((i.type.nil ?? 0) & 1) !== 0, nul: ((i.type.nil ?? 0) & 2) !== 0 } : { ...NONE, undef: ((i.type.nil ?? 0) & 1) !== 0, nul: ((i.type.nil ?? 0) & 2) !== 0 };
            // What it holds of nothing is its own to say, and goes with it.
            case 'mix': return i.type.nil ? { ...NONE, undef: a[0]!.undef, nul: a[0]!.nul === true } : NONE;
            // Of another type than it was said to be, it is nothing.
            case 'pick': return i.type.k === 'f64' ? TOP : { ...NONE, undef: i.type.k !== 'bool' };
            case 'is': case 'mop': case 'absent': case 'raised': case 'raise': return NONE;
            // One nothing names is anything at all.
            case 'caught': return i.type.k === 'f64' ? TOP : NONE;
            case 'bop': {
                if (i.fn === 'length') return { ...NONE, lo: 0, hi: 4294967295 };
                const elem = (f.values[i.args[0]!]?.type as { elem?: ArrayElem } | undefined)?.elem;
                return i.fn === 'get' && elem ? { ...LOADS[elem]!, nan: true, undef: true } : NONE;
            }
            case 'cop':
                // A key it lacks gets undefined; a stored key or value never is one (undefinedList refuses that).
                if (i.fn === 'get') return i.type.k === 'f64' ? { ...TOP, undef: true } : mayBeUndefined(i.type) ? { ...NONE, undef: true } : NONE;
                if (i.fn === 'size' || i.fn === 'slots') return interval(0, 4294967295);
                return i.type.k === 'f64' ? TOP : NONE;
            case 'field': return i.type.k === 'f64' ? { ...TOP, undef: fieldsUndef } : NONE;
            // A field of an object kept in arrays is a number or a boolean: undefined is never stored in one (undefinedList).
            // An object in a field may be one an array did not have: a field is not followed from where it was set.
            case 'oop': return i.fn === 'get' && i.type.k === 'f64' ? TOP : i.fn === 'get' && i.lacks && i.type.k !== 'bool' ? { ...NONE, undef: true } : i.fn === 'get' && i.type.k === 'string' ? { ...NONE, undef: strings.has(`${(f.values[i.args[0]!]!.type as { name: string }).name}.${i.field}`) }
                : i.fn === 'get' && i.type.k === 'obj' ? { ...NONE, undef: true } : NONE;
            case 'store': case 'setField': return NONE;
            // The receiver, once read without throwing: whatever it is, it is not undefined.
            case 'defined': return { ...a[0]!, undef: false, nul: false };
            case 'hold': return a[0]!;
            case 'pi': {
                const c = f.values[i.cond]!;
                if (c.op === 'isnil') {
                    const v = a[0]!;
                    if (i.truth) return { ...NONE, undef: (c.which & 1) !== 0 && v.undef, nul: (c.which & 2) !== 0 && v.nul === true };
                    return { ...v, undef: v.undef && !(c.which & 1), nul: v.nul === true && !(c.which & 2) };
                }
                if (c.op !== 'bin') return a[0]!;
                const [l, r] = c.args;
                const v = a[0]!;
                // The pi copies the operand it stands for; read the other side as it was compared.
                const vLeft = l === i.args[0];
                return narrow(v, c.bin, get(vLeft ? r! : l!), vLeft, i.truth);
            }
            case 'phi': {
                const block = f.blocks[i.block]!;
                let r = NONE;
                i.args.forEach((arg, k) => { if (reachable.has(block.preds[k]!)) r = join(r, get(arg)); });
                return r;
            }
        }
    };

    for (let changed = true, rounds = 0; changed; rounds++) {
        if (rounds > 200) throw new Error(`ranges: ${f.name} reached no fixpoint`);
        changed = false;
        for (const b of order) {
            const block = f.blocks[b]!;
            for (const i of [...block.phis, ...block.insts]) {
                if (((i.op === 'object' && i.type.k === 'struct') || i.op === 'setField')
                    && i.args.slice(i.op === 'setField' ? 1 : 0).some((x) => !f.values[x]!.type.nil && gone(get(x))) && !fieldsUndef) {
                    fieldsUndef = true;
                    changed = true;
                }
                let now = transfer(i);
                const box = assume.get(i.id);
                if (box) {
                    const held = guardedRange(now, box);
                    if (!same(held, now)) assumed.add(i.id); else assumed.delete(i.id);
                    now = held;
                }
                const old = ranges.get(i.id);
                if (old && same(old, now)) continue;
                // A phi on a loop's back edge that keeps growing is widened. One whose back edges bring only itself
                // (a local an inner loop passes on unchanged) is a copy of what comes in, which is widened where it grows.
                const back = i.op === 'phi' && f.blocks[i.block]!.preds
                    .some((p, k) => (rank.get(p) ?? -1) >= (rank.get(i.block) ?? 0) && i.args[k] !== i.id);
                const n = (visits.get(i.id) ?? 0) + 1;
                visits.set(i.id, n);
                if (back && old && n > 2) now = join(old, widen(old, now));
                if (old && same(old, now)) continue;
                ranges.set(i.id, now);
                changed = true;
            }
        }
    }

    let returns = NONE;
    for (const b of order) {
        const t = f.blocks[b]!.term!;
        if (t.k === 'return' && t.value !== null) returns = join(returns, get(t.value));
    }
    return { of: get, returns, reachable, assumed, paramUndef, strings, open };
}

/** The bound a speculated value is checked against: an int64 holds it and a sum of two. */
export const GUARD_BOUND = 2 ** 52;

/** Where an assumed value is taken to lie: whole, never NaN or -0, from `lo` to `hi`. */
export interface Bounds { readonly lo: number; readonly hi: number }

/** What a guard writes check: a whole number within ±GUARD_BOUND, where an int64 and the double agree. */
export const WHOLE: Bounds = { lo: -GUARD_BOUND, hi: GUARD_BOUND };

/** What a loop's entry may check of a bound it only reads: a whole number an int32 holds (facts.ts). */
export const INT32_BOUNDS: Bounds = { lo: INT32.lo, hi: INT32.hi };

/** What a check that a value is a whole number within `box`, never NaN or -0, leaves of its range. */
function guardedRange(r: Range, box: Bounds): Range {
    return {
        lo: Math.max(r.lo, box.lo), hi: Math.min(r.hi, box.hi),
        frac: false, nan: false, negz: false, undef: false, nul: false, bounds: r.bounds ?? [],
    };
}

/**
 * The ranges of every function in a module, each analysed after the ones it
 * calls — the order `lowerModule` lowers them in.
 */
export function analyzeModule(
    fns: ReadonlyMap<string, SsaFn>,
    /** Per function, the values to assume (see analyzeRanges). */
    assume: ReadonlyMap<string, ReadonlyMap<ValueId, Bounds>> = new Map(),
    /** The functions something outside the module may call; left out, any. */
    exports: ReadonlySet<string> | null = null,
): Map<string, Ranges> {
    // A parameter may be undefined when some call passes it an outside read: which
    // calls do is only known once their callers are analysed, so to a fixpoint.
    const undefParams = new Map<string, Set<number>>();
    // So may a field of a string, where some function stores one: every read of it, whoever made the object.
    const strings = new Set<string>();
    // What a function being analysed returns, as a call to it (from itself, or around a cycle) reads it: no value at
    // first, then each round's answer, widened after a few, until a round changes none.
    const guesses = new Map<string, Range>();
    for (let round = 0; ; round++) {
        if (round > fns.size + strings.size + 12) throw new Error('ranges: parameters reached no fixpoint');
        const out = new Map<string, Ranges>();
        const analysing = new Set<string>();
        const consulted = new Set<string>();
        const of = (name: string): Ranges => {
            let r = out.get(name);
            if (!r) {
                analysing.add(name);
                r = analyzeRanges(fns.get(name)!, (callee) => {
                    if (analysing.has(callee)) {
                        consulted.add(callee);
                        return guesses.get(callee) ?? NONE;
                    }
                    return of(callee).returns;
                }, (k) => undefParams.get(name)?.has(k) ?? false, assume.get(name), strings, exports === null || exports.has(name));
                analysing.delete(name);
                out.set(name, r);
            }
            return r;
        };
        for (const name of fns.keys()) of(name);
        let grew = false;
        for (const name of consulted) {
            const was = guesses.get(name) ?? NONE;
            let now = join(was, out.get(name)!.returns);
            if (round >= 4) now = { ...TOP, undef: now.undef, nan: true };
            if (!same(was, now)) { guesses.set(name, now); grew = true; }
        }
        for (const [name, f] of fns) {
            const r = out.get(name)!;
            for (const inst of f.values) {
                if (!r.reachable.has(inst.block)) continue;
                const stored = (shape: EirType, field: string, v: ValueId): void => {
                    if (shape.k !== 'obj' || f.values[v]!.type.k !== 'string' || f.values[v]!.type.nil || !gone(r.of(v)) || strings.has(`${shape.name}.${field}`)) return;
                    strings.add(`${shape.name}.${field}`);
                    grew = true;
                };
                if (inst.op === 'object') inst.args.forEach((v, k) => stored(inst.type, inst.names[k]!, v));
                if (inst.op === 'oop' && inst.fn === 'set') stored(f.values[inst.args[0]!]!.type, inst.field, inst.args[1]!);
                if (inst.op !== 'call') continue;
                inst.args.forEach((a, k) => {
                    // A parameter that may be nothing says so itself.
                    if (!gone(r.of(a)) || f.values[a]!.type.nil) return;
                    let set = undefParams.get(inst.fn);
                    if (!set) undefParams.set(inst.fn, (set = new Set()));
                    if (!set.has(k)) { set.add(k); grew = true; }
                });
            }
        }
        if (!grew) return out;
    }
}

/**
 * `f` again, as `module` analysed it but taking `assume` to hold: a region's analysis (facts.ts). Its calls return
 * what the module's analysis gave, so an assumption, which only the region's own guards check, reaches no other
 * function, and no call of `f` to itself.
 */
export function analyzeRegion(f: SsaFn, module: ReadonlyMap<string, Ranges>, assume: ReadonlyMap<ValueId, Bounds>): Ranges {
    const own = module.get(f.name)!;
    return analyzeRanges(f, (callee) => module.get(callee)!.returns, own.paramUndef, assume, own.strings, own.open);
}

/**
 * The value a string was first, before it was tested, held or met itself again round a loop: a string never changes,
 * so one length stands for all of them.
 */
export function sameString(f: SsaFn, id: ValueId): ValueId {
    const roots = new Set<ValueId>();
    const seen = new Set<ValueId>();
    const find = (v: ValueId): void => {
        if (seen.has(v)) return;
        seen.add(v);
        const i = f.values[v]!;
        if (i.op === 'defined' || i.op === 'pi' || i.op === 'hold' || i.op === 'as') find(i.args[0]!);
        else if (i.op === 'phi') i.args.forEach(find);
        else roots.add(v);
    };
    find(id);
    return roots.size === 1 ? [...roots][0]! : id;
}

/**
 * The first `a + b` (StrOp 'plus') JS might add as numbers, or null: JS joins only when a side is a
 * string when it runs, and a string here may be undefined (an array's element that was not there).
 * A side made from a number or a boolean is no string; a side that is a string and cannot be undefined
 * makes it a join.
 */
export function undefinedPlus(f: SsaFn, r: Ranges): ValueId | null {
    for (let id = 0; id < f.values.length; id++) {
        const inst = f.values[id]!;
        if (inst.op !== 'strop' || inst.fn !== 'plus' || !r.reachable.has(inst.block)) continue;
        const string = (a: ValueId): boolean => {
            const v = f.values[a]!;
            return !(v.op === 'strop' && (v.fn === 'fromNumber' || v.fn === 'fromBool')) && !r.of(a).undef;
        };
        if (!inst.args.some((a, k) => k !== inst.made && string(a))) return id;
    }
    return null;
}

/** The first `===`/`!==` both of whose sides may be a read from outside an array, or null. */
export function undefinedComparison(f: SsaFn, r: Ranges): ValueId | null {
    for (const id of f.equalities) {
        const inst = f.values[id]!;
        if (!r.reachable.has(inst.block)) continue;
        // Undefined on both sides is equal in JS and NaN here is not; null on either was 0 here.
        if (inst.args.every((a) => r.of(a).undef) || inst.args.some((a) => r.of(a).nul)) return id;
    }
    return null;
}

/**
 * The first array operation where undefined and NaN, which this layer reads
 * alike, would part ways, or null, with why. An array this layer holds never
 * holds undefined, only holes (which read as undefined everywhere they are
 * read here) and numbers, and has no key "NaN" or "undefined"; so these are
 * refused: storing a value that may be undefined, a key that may be NaN or
 * undefined, includes() looking for one that may be undefined, an end that
 * may be undefined (no end in JS, 0 here), and a length JS would throw at.
 */
export function undefinedList(f: SsaFn, r: Ranges): string | null {
    for (let id = 0; id < f.values.length; id++) {
        const inst = f.values[id]!;
        if (!r.reachable.has(inst.block)) continue;
        // A field of an object held by reference holds a number, and is read from where no analysis follows it.
        const number = (a: ValueId): boolean => f.values[a]!.type.k === 'f64';
        if ((inst.op === 'object' && inst.type.k === 'obj' && inst.args.some((a) => number(a) && !f.values[a]!.type.nil && gone(r.of(a))))
            || (inst.op === 'oop' && inst.fn === 'set' && number(inst.args[1]!) && !f.values[inst.args[1]!]!.type.nil && gone(r.of(inst.args[1]!)))) {
            return 'stores a value that may be undefined in a field of an object held by reference';
        }
        if (inst.op === 'cop') {
            // A number's undefined is NaN here, and a Set or a Map keeps undefined apart from NaN.
            const coll = inst.fn === 'make' ? inst.type : f.values[inst.args[0]!]!.type;
            const keyed = inst.fn === 'has' || inst.fn === 'add' || inst.fn === 'set' || inst.fn === 'get' || inst.fn === 'delete';
            if (keyed && (coll.k === 'set' || coll.k === 'map') && coll.key.k === 'f64' && !coll.key.nil && gone(r.of(inst.args[1]!))) {
                return 'uses a key that may be undefined in a Set or a Map (JS keeps undefined apart from NaN)';
            }
            if (inst.fn === 'set' && coll.k === 'map' && coll.value.k === 'f64' && !coll.value.nil && gone(r.of(inst.args[2]!))) {
                return 'stores a value that may be undefined in a Map';
            }
            continue;
        }
        // Left out, an end is the length; undefined is too, where NaN is 0.
        if (inst.op === 'bop' && (inst.fn === 'slice' || inst.fn === 'subarray' || inst.fn === 'fill')) {
            const end = inst.args[inst.fn === 'fill' ? 3 : 2];
            if (end !== undefined && gone(r.of(end))) return `gives ${inst.fn} an end that may be undefined (JS: no end)`;
        }
        if (inst.op !== 'lop') continue;
        // An array of strings or objects holds undefined as itself: only an array of numbers conflates it with NaN.
        const list = inst.fn === 'make' ? inst.type : f.values[inst.args[0]!]!.type;
        if (list.k !== 'list' || list.elem.k !== 'f64' || list.elem.nil) continue;
        const at = (k: number) => (inst.args[k] === undefined ? null : r.of(inst.args[k]!));
        const undef = (k: number): boolean => { const x = at(k); return x !== null && gone(x); };
        switch (inst.fn) {
            case 'make': if (inst.args.some((_, k) => undef(k))) return 'stores a value that may be undefined in an array'; break;
            case 'push': if (inst.args.some((_, k) => k > 0 && undef(k))) return 'stores a value that may be undefined in an array'; break;
            case 'set': {
                const key = at(1)!;
                if (key.nan || gone(key)) return 'writes an array at a key that may be NaN or undefined (JS keys them "NaN" and "undefined")';
                if (undef(2)) return 'stores a value that may be undefined in an array';
                break;
            }
            case 'fill': if (undef(1)) return 'stores a value that may be undefined in an array'; if (undef(3)) return 'gives fill an end that may be undefined (JS: no end)'; break;
            case 'slice': if (undef(2)) return 'gives slice an end that may be undefined (JS: no end)'; break;
            case 'includes': if (undef(1)) return 'looks for a value that may be undefined (JS finds it in a hole)'; break;
            case 'setLength': {
                const n = at(1)!;
                if (n.frac || n.nan || gone(n) || n.lo < 0 || n.hi > 4294967295) return 'sets a length that may not be one (JS throws)';
                break;
            }
            default: break;
        }
    }
    return null;
}

/**
 * The first string operation given a value that may be a read from outside an
 * array where undefined and NaN part ways, or null: written out, undefined is
 * "undefined" and NaN "NaN"; as slice's, substring's or endsWith's end,
 * undefined is "no end" and NaN is 0. Everywhere else a string operation
 * reads them alike (an index of either is 0, a char code of either is 0).
 */
export function undefinedText(f: SsaFn, r: Ranges): ValueId | null {
    for (let id = 0; id < f.values.length; id++) {
        const inst = f.values[id]!;
        if (inst.op !== 'strop' || !r.reachable.has(inst.block)) continue;
        const end = inst.fn === 'slice' || inst.fn === 'substring' || inst.fn === 'endsWith' ? inst.args[2] : undefined;
        const shown = inst.fn === 'fromNumber' || inst.fn === 'fromBool' ? inst.args[0] : undefined;
        if ((end !== undefined && gone(r.of(end))) || (shown !== undefined && gone(r.of(shown)))) return id;
    }
    return null;
}

/**
 * Where a value the types call plain may be nothing and the program could tell, or null, with why. A plain number
 * that was undefined is NaN here and one that was null 0 (`as`: a `!` that was wrong, a read past an array's end),
 * which arithmetic cannot tell from JS's own conversion; taken where nothing is told apart, it could.
 */
export function mistakenPlain(f: SsaFn, r: Ranges): string | null {
    for (const inst of f.values) {
        if (!r.reachable.has(inst.block)) continue;
        const v = (k: number): SsaInst => f.values[inst.args[k]!]!;
        const number = (x: SsaInst): boolean => (x.type.k === 'f64' || x.type.k === 'bool') && !x.type.nil;
        switch (inst.op) {
            case 'as':
                if (inst.type.nil && number(v(0)) && gone(r.of(inst.args[0]!))) return 'takes a value that may be undefined, though its type says not, as one that may';
                // An array, a Set or a Map has no throwing read here: what is read as one must be one.
                if (!inst.type.nil && v(0).type.nil && ['list', 'set', 'map', 'buf'].includes(inst.type.k) && gone(r.of(inst.args[0]!))) {
                    return 'reads an array, a Set or a Map that may be undefined or null where it is read';
                }
                break;
            case 'mix': if (number(v(0)) && gone(r.of(inst.args[0]!))) return 'holds a value that may be undefined, though its type says not, among those of other types'; break;
            case 'isnil': if (number(v(0)) && gone(r.of(inst.args[0]!))) return 'asks whether a value is undefined that may be, though its type says not'; break;
            case 'nileq': if (inst.args.some((a, k) => number(v(k)) && gone(r.of(a)))) return 'compares a value that may be undefined, though its type says not'; break;
            case 'host': if (inst.args.some((a, k) => number(v(k)) && gone(r.of(a)))) return 'hands JS a value that may be undefined, though its type says not'; break;
            // A key or an index made from null is 0 here and "null" in JS.
            case 'lop': case 'cop': case 'bop': case 'load': case 'store': case 'strop':
                if (inst.args.some((a, k) => number(v(k)) && r.of(a).nul)) return 'uses a value that may be null as a number where JS would not';
                break;
            default: break;
        }
    }
    return null;
}
