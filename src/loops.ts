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
import type { EirFn, Expr, Place, Stmt } from './eir';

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
function isStep(s: Stmt, v: number): boolean {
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
        if (s.s === 'if') return onlySteps(s.then, v, false, nested) && onlySteps(s.otherwise, v, false, nested);
        if (s.s === 'while' || s.s === 'rowLoop') return onlySteps(s.body, v, false, true);
        return true;
    });
}

/** The locals anything in `list` writes. */
function written(list: readonly Stmt[], out = new Set<number>()): Set<number> {
    for (const s of list) {
        if (s.s === 'assign' && s.target.p === 'local') out.add(s.target.id);
        else if (s.s === 'let' || s.s === 'random') out.add(s.id);
        else if (s.s === 'if') { written(s.then, out); written(s.otherwise, out); }
        else if (s.s === 'while') written(s.body, out);
        else if (s.s === 'rowLoop') {
            written(s.body, out);
            if (s.entity !== null) out.add(s.entity);
            for (const b of s.binds) out.add(b);
        }
    }
    return out;
}

/** Whether `e` has one value for the whole loop: constants, unwritten locals, lengths, pure arithmetic. */
function invariant(e: Expr, changed: ReadonlySet<number>): boolean {
    switch (e.e) {
        case 'const': return true;
        case 'len': return e.arr.p === 'local';
        case 'read': return e.place.p === 'local' && !changed.has(e.place.id) && e.type.k === 'f64';
        case 'neg': return invariant(e.v, changed);
        case 'bin': return ['+', '-', '*', '/'].includes(e.op) && invariant(e.l, changed) && invariant(e.r, changed);
        case 'call': return e.target.k === 'math' && e.args.every((a) => invariant(a, changed));
        default: return false;
    }
}

/** Every array access in `list` indexed by `v + c`, as array local -> the range of c. */
function uses(list: readonly Stmt[], v: number): Map<number, { min: number; max: number }> {
    const out = new Map<number, { min: number; max: number }>();
    const note = (arr: Place, index: Expr): void => {
        const c = offsetOf(index, v);
        if (c === null || arr.p !== 'local') return;
        const r = out.get(arr.id);
        out.set(arr.id, r ? { min: Math.min(r.min, c), max: Math.max(r.max, c) } : { min: c, max: c });
    };
    const expr = (e: Expr): void => {
        switch (e.e) {
            case 'index': note(e.arr, e.index); expr(e.index); break;
            case 'bin': case 'logic': expr(e.l); expr(e.r); break;
            case 'neg': case 'not': expr(e.v); break;
            case 'select': expr(e.cond); expr(e.then); expr(e.otherwise); break;
            case 'call': e.args.forEach(expr); break;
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
                case 'rowLoop': stmts(s.body); break;
                default: break;
            }
        }
    };
    stmts(list);
    return out;
}

/** The loop as a counted one, or null when it is not one or frees no access. */
export function countedLoop(s: Stmt & { s: 'while' }): CountedLoop | null {
    const c = s.cond;
    if (c.e !== 'bin' || (c.op !== '<' && c.op !== '<=')) return null;
    if (c.l.e !== 'read' || c.l.place.p !== 'local' || c.l.type.k !== 'f64') return null;
    const v = c.l.place.id;
    const last = s.body[s.body.length - 1];
    if (!last || !isStep(last, v) || !onlySteps(s.body, v, true, false)) return null;
    if (!invariant(c.r, written(s.body))) return null;
    const found = uses(s.body, v);
    return found.size > 0 ? { v, op: c.op, bound: c.r, uses: found } : null;
}

/**
 * A loop whose index locals change only by `x = x + c` outside nested loops.
 * Each gets an int64 shadow, equal to it while it is a whole number within
 * 2^53, and `a[x + c]` is tested on the shadow with one unsigned compare.
 */
export interface ShadowLoop {
    /** Local -> the sum of its steps' sizes, the most one pass moves it. */
    readonly vars: ReadonlyMap<number, number>;
    /**
     * Set when the loop's test holds each stepped local in — rising below, or
     * falling above, an unchanging bound or a local moving the other way — so
     * no pass needs a range check; the unchanging bounds the entry test takes.
     */
    readonly bounded: readonly Expr[] | null;
}

/** `v = v + c` or `v = v - c`: c, signed, or null. */
export function stepOf(s: Stmt, v: number): number | null {
    if (s.s !== 'assign' || s.target.p !== 'local' || s.target.id !== v) return null;
    return offsetOf(s.value, v) || null;
}

export function shadowLoop(s: Stmt & { s: 'while' }): ShadowLoop | null {
    const candidates = new Set<number>();
    const note = (index: Expr): void => {
        const read = (e: Expr): void => {
            if (e.e === 'read' && e.place.p === 'local' && e.type.k === 'f64') candidates.add(e.place.id);
        };
        if (index.e === 'read') read(index);
        else if (index.e === 'bin') { read(index.l); read(index.r); }
    };
    const scan = (list: readonly Stmt[]): void => {
        const expr = (e: Expr): void => {
            switch (e.e) {
                case 'index': note(e.index); expr(e.index); break;
                case 'bin': case 'logic': expr(e.l); expr(e.r); break;
                case 'neg': case 'not': expr(e.v); break;
                case 'select': expr(e.cond); expr(e.then); expr(e.otherwise); break;
                case 'call': e.args.forEach(expr); break;
                case 'object': e.fields.forEach(([, f]) => expr(f)); break;
                default: break;
            }
        };
        for (const st of list) {
            switch (st.s) {
                case 'store': note(st.index); expr(st.index); expr(st.value); break;
                case 'let': case 'assign': case 'do': expr(st.value); break;
                case 'return': if (st.value) expr(st.value); break;
                case 'if': expr(st.cond); scan(st.then); scan(st.otherwise); break;
                case 'while': expr(st.cond); scan(st.body); break;
                default: break;
            }
        }
    };
    scan(s.body);
    const vars = new Map<number, number>();
    const rises = new Map<number, boolean>();
    for (const v of candidates) {
        let slack = 0;
        let ok = true;
        let up = false;
        let down = false;
        const walk = (list: readonly Stmt[], nested: boolean): void => {
            for (const st of list) {
                if (!ok) return;
                if (st.s === 'assign' && st.target.p === 'local' && st.target.id === v) {
                    const c = stepOf(st, v);
                    if (c === null || nested) { ok = false; return; }
                    slack += Math.abs(c);
                    if (c > 0) up = true; else down = true;
                } else if ((st.s === 'let' || st.s === 'random') && st.id === v) {
                    ok = false;
                } else if (st.s === 'if') {
                    walk(st.then, nested);
                    walk(st.otherwise, nested);
                } else if (st.s === 'while' || st.s === 'rowLoop') {
                    walk(st.body, true);
                }
            }
        };
        walk(s.body, false);
        if (ok) {
            vars.set(v, slack);
            if (up !== down) rises.set(v, up);
        }
    }
    return vars.size > 0 ? { vars, bounded: bounds(s, vars, rises) } : null;
}

/** The unchanging bounds that hold each stepped local in, or null when one is not held. */
function bounds(s: Stmt & { s: 'while' }, vars: ReadonlyMap<number, number>, rises: ReadonlyMap<number, boolean>): Expr[] | null {
    const conjuncts: Expr[] = [];
    const split = (e: Expr): void => {
        if (e.e === 'logic' && e.op === '&&') { split(e.l); split(e.r); } else conjuncts.push(e);
    };
    split(s.cond);
    const changed = written(s.body);
    const localOf = (e: Expr): number | null => (e.e === 'read' && e.place.p === 'local' ? e.place.id : null);
    const found: Expr[] = [];
    for (const [v, slack] of vars) {
        if (slack === 0) continue;
        const up = rises.get(v);
        if (up === undefined) return null;
        // `v < X` (or `X > v`) holds a rising v; `X < v` (or `v > X`) a falling one.
        const held = conjuncts.some((c) => {
            if (c.e !== 'bin' || !['<', '<=', '>', '>='].includes(c.op)) return false;
            const less = c.op === '<' || c.op === '<=';
            const [lo, hi] = less ? [c.l, c.r] : [c.r, c.l];
            const [mine, other] = up ? [lo, hi] : [hi, lo];
            if (localOf(mine) !== v) return false;
            const w = localOf(other);
            if (w !== null && vars.has(w) && (vars.get(w) ?? 0) > 0) return rises.get(w) === !up;
            if (invariant(other, changed)) { found.push(other); return true; }
            return false;
        });
        if (!held) return null;
    }
    return found;
}

/**
 * Locals given only elements of arrays of one type and read only as values
 * stored into such arrays: held as that element's C type, since a double and
 * back gives the same bits. `elemOf` names an array local's element type.
 */
export function movedLocals(
    body: readonly Stmt[],
    elemOf: (id: number) => string | null,
): Map<number, string> {
    const given = new Map<number, string | false>();
    const readElsewhere = new Set<number>();
    const storedAs = new Map<number, string | false>();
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
            case 'call': e.args.forEach(expr); break;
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
                case 'rowLoop': stmts(s.body); break;
                default: break;
            }
        }
    };
    stmts(body);
    const out = new Map<number, string>();
    for (const [id, elem] of given) {
        if (elem && !readElsewhere.has(id) && storedAs.get(id) === elem) out.set(id, elem);
    }
    return out;
}

/**
 * The first `===` or `!==` in `body` whose two sides may both be a read from
 * outside an array, or null. Such a read is undefined in JS, which equals
 * itself, and NaN here, which does not; every other use of the two agrees.
 * A local may be one when anything it is given may be (found to a fixpoint).
 */
export function undefinedEquality(body: readonly Stmt[], fns: ReadonlyMap<string, EirFn> = new Map()): Expr | null {
    return mayUndefined(body, fns).equality;
}

/** Whether a function may return a read from outside an array, which JS returns as undefined. */
function returnsUndefined(fn: EirFn, fns: ReadonlyMap<string, EirFn>): boolean {
    let cached = RETURNS.get(fn);
    if (cached === undefined) {
        RETURNS.set(fn, false);
        cached = mayUndefined(fn.body, fns).returns;
        RETURNS.set(fn, cached);
    }
    return cached;
}
const RETURNS = new WeakMap<EirFn, boolean>();

/**
 * Which values in `body` may be a read from outside an array: an element read,
 * a local or an object field given one (to a fixpoint), a call to a function
 * that may return one, a choice with one as an arm.
 */
function mayUndefined(body: readonly Stmt[], fns: ReadonlyMap<string, EirFn>): { equality: Expr | null; returns: boolean } {
    const given: [number, Expr][] = [];
    // Object fields are taken together: one given such a read makes every field read one.
    const fieldValues: Expr[] = [];
    const collect = (list: readonly Stmt[]): void => {
        for (const s of list) {
            if (s.s === 'let') given.push([s.id, s.value]);
            else if (s.s === 'assign' && s.target.p === 'local') given.push([s.target.id, s.value]);
            else if (s.s === 'assign') fieldValues.push(s.value);
            else if (s.s === 'if') { collect(s.then); collect(s.otherwise); }
            else if (s.s === 'while' || s.s === 'rowLoop') collect(s.body);
        }
    };
    collect(body);
    const maybe = new Set<number>();
    let fields = false;
    const literals = (e: Expr, out: Expr[]): void => {
        if (e.e === 'object') for (const [, v] of e.fields) { out.push(v); literals(v, out); }
    };
    for (const [, v] of given) literals(v, fieldValues);
    const may = (e: Expr): boolean => e.e === 'index'
        || (e.e === 'read' && e.place.p === 'local' && maybe.has(e.place.id))
        || (e.e === 'read' && e.place.p === 'field' && fields)
        || (e.e === 'select' && (may(e.then) || may(e.otherwise)))
        || (e.e === 'call' && e.target.k === 'fn' && fns.has(e.target.name) && returnsUndefined(fns.get(e.target.name)!, fns));
    for (let grew = true; grew;) {
        grew = false;
        for (const [id, v] of given) if (!maybe.has(id) && may(v)) { maybe.add(id); grew = true; }
        if (!fields && fieldValues.some(may)) { fields = true; grew = true; }
    }
    let returns = false;
    let found: Expr | null = null;
    const expr = (e: Expr): void => {
        if (found) return;
        switch (e.e) {
            case 'bin':
                if ((e.op === '==' || e.op === '!=') && may(e.l) && may(e.r)) { found = e; return; }
                expr(e.l); expr(e.r); break;
            case 'logic': expr(e.l); expr(e.r); break;
            case 'neg': case 'not': expr(e.v); break;
            case 'select': expr(e.cond); expr(e.then); expr(e.otherwise); break;
            case 'call': e.args.forEach(expr); break;
            case 'index': expr(e.index); break;
            case 'object': e.fields.forEach(([, f]) => expr(f)); break;
            default: break;
        }
    };
    const walk = (list: readonly Stmt[]): void => {
        for (const s of list) {
            switch (s.s) {
                case 'let': case 'assign': case 'do': expr(s.value); break;
                case 'store': expr(s.index); expr(s.value); break;
                case 'return':
                    if (s.value) { expr(s.value); if (may(s.value)) returns = true; }
                    break;
                case 'emit': s.args.forEach(expr); break;
                case 'if': expr(s.cond); walk(s.then); walk(s.otherwise); break;
                case 'while': expr(s.cond); walk(s.body); break;
                case 'rowLoop': walk(s.body); break;
                default: break;
            }
        }
    };
    walk(body);
    return { equality: found, returns };
}
