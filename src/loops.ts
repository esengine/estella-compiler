// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    loops.ts
 * @brief   Counted loops: where a typed array access needs no check of its own.
 *
 * @details A loop `while (i < X) { ...; i = i + 1 }` whose counter changes
 *          nowhere else, and whose bound changes nowhere in it, reaches every
 *          access in its body with `i` a whole number below X. If `i` starts as
 *          a whole number at least `-c`, and X + c is at most an array's
 *          length, `a[i + c]` is inside the array on every pass. The emitter
 *          tests that once, before the loop, and runs a copy of the loop whose
 *          accesses skip the per-access test; when it fails, the loop as
 *          written runs. Both give the same numbers.
 */
import { bodiesOf, bindsIn, exprsOf, partsOf, type Expr, type Place, type Stmt } from './eir';

/** What a counted loop's entry test needs, and which accesses it frees. */
export interface CountedLoop {
    /** The counter, a local. */
    readonly v: number;
    readonly op: '<' | '<=';
    /** X, which nothing in the body changes. */
    readonly bound: Expr;
    /** Each array indexed by `v + c` in the body, with the least and the greatest c. */
    readonly uses: ReadonlyMap<number, { readonly min: number; readonly max: number }>;
}

/** `v + c` (or `v - c`, or `v`) with c a whole-number constant: c, or null. */
export function offsetOf(index: Expr, v: number): number | null {
    const isV = (e: Expr): boolean => e.e === 'read' && e.place.p === 'local' && e.place.id === v;
    if (isV(index)) return 0;
    if (index.e !== 'bin' || (index.op !== '+' && index.op !== '-')) return null;
    const c = index.r.e === 'const' && typeof index.r.value === 'number' ? index.r.value : null;
    if (c === null || !Number.isInteger(c) || Math.abs(c) > 1 << 20) return null;
    if (isV(index.l)) return index.op === '+' ? c : -c;
    if (index.op === '+' && isV(index.r) && index.l.e === 'const' && typeof index.l.value === 'number'
        && Number.isInteger(index.l.value) && Math.abs(index.l.value) <= 1 << 20) {
        return index.l.value;
    }
    return null;
}

/** `v = v + 1`. */
export function isStep(s: Stmt, v: number): boolean {
    return s.s === 'assign' && s.target.p === 'local' && s.target.id === v
        && s.value.e === 'bin' && s.value.op === '+'
        && s.value.l.e === 'read' && s.value.l.place.p === 'local' && s.value.l.place.id === v
        && s.value.r.e === 'const' && s.value.r.value === 1;
}

/**
 * Whether every write of `v` in `list` is a step taken just before the loop's
 * test: the body's last statement, or one right before a `continue` of this
 * loop. Inside a nested loop, `v` is not written at all.
 */
function onlySteps(list: readonly Stmt[], v: number, top: boolean, nested: boolean): boolean {
    return list.every((s, k) => {
        if (s.s === 'assign' && s.target.p === 'local' && s.target.id === v) {
            if (nested || !isStep(s, v)) return false;
            return (top && k === list.length - 1) || list[k + 1]?.s === 'continue';
        }
        if (s.s === 'let' || s.s === 'random') return s.id !== v;
        if (s.s === 'if' || s.s === 'try' || s.s === 'block') return (s.s !== 'try' || s.caught !== v) && bodiesOf(s).every((b) => onlySteps(b, v, false, nested));
        if (s.s === 'while' || s.s === 'rowLoop') return onlySteps(s.body, v, false, true);
        return true;
    });
}

/** The locals anything in `list` writes. */
export function written(list: readonly Stmt[], out = new Set<number>()): Set<number> {
    for (const s of list) {
        for (const e of exprsOf(s)) for (const b of bindsIn(e)) out.add(b.id);
        if (s.s === 'assign' && s.target.p === 'local') out.add(s.target.id);
        else if (s.s === 'let' || s.s === 'random') out.add(s.id);
        else if (s.s === 'if' || s.s === 'while' || s.s === 'try' || s.s === 'block') {
            for (const b of bodiesOf(s)) written(b, out);
            if (s.s === 'try' && s.caught !== null) out.add(s.caught);
        }
        else if (s.s === 'rowLoop') {
            written(s.body, out);
            if (s.entity !== null) out.add(s.entity);
            for (const b of s.binds) out.add(b);
        }
    }
    return out;
}

/** Whether `e` has one value for the whole loop: constants, unwritten locals, lengths, pure arithmetic. */
export function invariant(e: Expr, changed: ReadonlySet<number>): boolean {
    switch (e.e) {
        case 'const': return true;
        case 'len': return e.arr.p === 'local' && !changed.has(e.arr.id);
        case 'read': return e.place.p === 'local' && !changed.has(e.place.id) && e.type.k === 'f64';
        case 'neg': return invariant(e.v, changed);
        case 'bin': return ['+', '-', '*', '/'].includes(e.op) && invariant(e.l, changed) && invariant(e.r, changed);
        case 'call': return e.target.k === 'math' && e.args.every((a) => invariant(a, changed));
        default: return false;
    }
}

/** Every array access in `list` indexed by `v + c`, as array local -> the range of c. */
function uses(list: readonly Stmt[], v: number, ignore: (index: Expr) => boolean): Map<number, { min: number; max: number }> {
    const out = new Map<number, { min: number; max: number }>();
    // An array bound in the body is another each pass: the entry test knows none of them.
    const bound = written(list);
    const note = (arr: Place, index: Expr): void => {
        if (ignore(index)) return;
        const c = offsetOf(index, v);
        if (c === null || arr.p !== 'local' || bound.has(arr.id)) return;
        const r = out.get(arr.id);
        out.set(arr.id, r ? { min: Math.min(r.min, c), max: Math.max(r.max, c) } : { min: c, max: c });
    };
    const expr = (e: Expr): void => {
        switch (e.e) {
            case 'index': note(e.arr, e.index); expr(e.index); break;
            case 'bin': case 'logic': expr(e.l); expr(e.r); break;
            case 'neg': case 'not': expr(e.v); break;
            case 'select': expr(e.cond); expr(e.then); expr(e.otherwise); break;
            case 'as': case 'isnil': case 'nileq': case 'bind': case 'needs': case 'seq': case 'view': case 'cast': case 'mix': case 'pick': case 'is': case 'mop': case 'bop': partsOf(e).forEach(expr); break;
            case 'call': case 'strop': case 'lop': case 'cop': case 'oop': e.args.forEach(expr); break;
            case 'object': e.fields.forEach(([, f]) => expr(f)); break;
            default: break;
        }
    };
    const stmts = (l: readonly Stmt[]): void => {
        for (const s of l) {
            switch (s.s) {
                case 'store': note(s.arr, s.index); expr(s.index); expr(s.value); break;
                case 'let': case 'assign': case 'do': expr(s.value); break;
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
    stmts(list);
    return out;
}

/** The loop as a counted one, or null when it is not one or frees no access. */
export function countedLoop(s: Stmt & { s: 'while' }, ignore: (index: Expr) => boolean = () => false): CountedLoop | null {
    const c = s.cond;
    if (c.e !== 'bin' || (c.op !== '<' && c.op !== '<=')) return null;
    if (c.l.e !== 'read' || c.l.place.p !== 'local' || c.l.type.k !== 'f64') return null;
    const v = c.l.place.id;
    const last = s.body[s.body.length - 1];
    if (!last || !isStep(last, v) || !onlySteps(s.body, v, true, false)) return null;
    if (!invariant(c.r, written(s.body))) return null;
    const found = uses(s.body, v, ignore);
    return found.size > 0 ? { v, op: c.op, bound: c.r, uses: found } : null;
}
