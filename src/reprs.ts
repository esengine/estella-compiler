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
 *            i32  an int32_t: what `|`, `&`, `^`, `<<`, `>>`, Math.imul and Math.clz32 give
 *            u32  a uint32_t: what `>>>` gives
 *            i64  an int64_t: a whole number within 2^53, never NaN or -0, where it and the double are the same
 *                 number (an int64 local, a length, a sum or product of integers the range analysis keeps
 *                 whole)
 *            f64  a double: everything else
 *
 *          Every representation but f64 holds its value exactly, so the double JS has is a conversion away and
 *          a consumer takes the one it wants: a comparison of two integers compares them as int64, a bitwise
 *          operand takes its 32 bits by a cast where a double needs ToUint32, an index is an int64 already.
 *
 *          The rules are here and nowhere else; the emitter (codegen.ts) asks `of(e)` and converts at the
 *          edges. What it is computed from: the range analysis over the SSA (ranges.ts, by facts.ts), and how
 *          the emitter holds each local, which is the emitter's to say (an int64 local, a double, a float an
 *          array element is moved in as).
 */
import type { Expr } from './eir';
import type { Range } from './ranges';

export type Repr = 'f64' | 'i64' | 'i32' | 'u32';

/** Whether `r` is one of the integer representations. */
export const isInt = (r: Repr): boolean => r !== 'f64';

/** The C type a representation is held in. */
export const C_TYPE: Readonly<Record<Repr, string>> = { f64: 'double', i64: 'int64_t', i32: 'int32_t', u32: 'uint32_t' };

/** A whole number within 2^53, never NaN, -0 or an outside read: an int64 holds it exactly. */
export function wholeRange(r: Range): boolean {
    return !r.frac && !r.nan && !r.negz && !r.undef && r.lo >= -(2 ** 53) && r.hi <= 2 ** 53;
}

/** A whole-number constant an int64 holds exactly, as JS has it (not -0). */
export function wholeConst(v: number): boolean {
    return Number.isInteger(v) && Math.abs(v) <= 2 ** 53 && !Object.is(v, -0);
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
            case 'bin':
                if (SIGNED32.has(e.op)) return 'i32';
                if (e.op === '>>>') return 'u32';
                if (e.op === '+' || e.op === '-' || e.op === '*') return this.arithmetic(e, e.l, e.r);
                return 'f64';
            case 'neg': return this.arithmetic(e, e.v, null);
            case 'call':
                if (e.target.k === 'math' && (e.target.fn === 'imul' || e.target.fn === 'clz32')) return 'i32';
                return 'f64';
            default: return 'f64';
        }
    }

    /**
     * `+`, `-`, `*` and negation of integers, in int64, where the range analysis keeps the result whole within
     * 2^53 and never -0: there the int64 sum is the double one. A product's range may be one a speculation's
     * guard assumed (facts.ts), not one its factors give: its factors must bound it, so int64 cannot overflow.
     */
    private arithmetic(e: Expr, l: Expr, r: Expr | null): Repr {
        const range = this.inputs.range(e);
        if (!range || !wholeRange(range)) return 'f64';
        if (!this.int(l) || (r && !this.int(r))) return 'f64';
        if (r && (this.inputs.effects(l) || this.inputs.effects(r))) return 'f64';
        if (e.e === 'bin' && e.op === '*') {
            const small = (x: Expr): boolean => {
                const xr = this.inputs.range(x);
                return !!xr && xr.lo >= -(2 ** 26) && xr.hi <= 2 ** 26;
            };
            if (!small(l) || !small(r!)) return 'f64';
        }
        return 'i64';
    }
}
