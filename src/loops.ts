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
 *          written runs. Both give the same numbers. An index `a * i + c` (a
 *          whole a from 1, through locals the body sets so once each pass) is
 *          tested at the last i the bound allows.
 */
import { bodiesOf, bindsIn, exprsOf, partsOf, type Expr, type Place, type Stmt } from './eir';

/** What a counted loop's entry test needs, and which accesses it frees. */
export interface CountedLoop {
    /** The counter, a local. */
    readonly v: number;
    readonly op: '<' | '<=';
    /** X, which nothing in the body changes. */
    readonly bound: Expr;
    /** Each array indexed by `a * v + c` in the body, one a for each, with the least and the greatest c. */
    readonly uses: ReadonlyMap<number, Use>;
    /** Each of those indices, as its a and c. */
    readonly at: ReadonlyMap<Expr, Affine>;
}

/** `a * v + terms + c`: each term an expression the loop does not change, times a whole number. */
export interface Affine { readonly a: number; readonly c: number; readonly terms: readonly Term[] }
export interface Term { readonly k: number; readonly e: Expr }
/** One array's accesses: all with one a and one sum of terms, the constants from `min` to `max`. */
export interface Use { readonly a: number; readonly terms: readonly Term[]; readonly min: number; readonly max: number }

/** The most a factor or an offset of an index may be, so that no sum of them leaves what a double holds whole. */
const FAR = 1 << 20;
/** The same of what multiplies a term, each within 2^32, and the most terms: with them a sum stays below 2^53. */
const FAR_TERM = 1 << 16;
const TERMS = 4;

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

/** Every array access in `list` indexed by `a * v + c`, as array local -> its a and the range of c; each index's form in `at`. */
function uses(list: readonly Stmt[], v: number, ignore: (index: Expr) => boolean, at: Map<Expr, Affine>): Map<number, Use> {
    const out = new Map<number, Use>();
    const mixed = new Set<number>();
    // An array bound in the body is another each pass: the entry test knows none of them.
    const bound = written(list);
    // A local the body sets once, at its top, before what reads it: there each pass, `a * v + c` of that pass's v.
    const once = new Map<number, number>();
    const count = (id: number): void => { once.set(id, (once.get(id) ?? 0) + 1); };
    const counting = (l: readonly Stmt[]): void => l.forEach((x) => {
        for (const e of exprsOf(x)) for (const b of bindsIn(e)) count(b.id);
        if ((x.s === 'assign' && x.target.p === 'local')) count(x.target.id);
        if (x.s === 'let' || x.s === 'random') count(x.id);
        if (x.s === 'try' && x.caught !== null) count(x.caught);
        if (x.s === 'rowLoop') { if (x.entity !== null) count(x.entity); x.binds.forEach(count); }
        bodiesOf(x).forEach(counting);
    });
    counting(list);
    const defs = new Map<number, Affine>();
    const key = (t: readonly Term[]): string => JSON.stringify(t);
    /** `x + k * y`; null where a term falls out, as one that is no whole number still makes the sum none. */
    const add = (x: readonly Term[], y: readonly Term[], k: number): Term[] | null => {
        const out = new Map(x.map((t) => [JSON.stringify(t.e), t]));
        for (const t of y) {
            const s = JSON.stringify(t.e);
            const n = (out.get(s)?.k ?? 0) + k * t.k;
            if (n === 0) return null;
            out.set(s, { k: n, e: t.e });
        }
        return [...out.entries()].sort(([p], [q]) => (p < q ? -1 : p > q ? 1 : 0)).map(([, t]) => t);
    };
    const affine = (e: Expr): Affine | null => {
        if (e.e === 'read' && e.place.p === 'local' && e.place.id === v) return { a: 1, c: 0, terms: [] };
        if (e.e === 'read' && e.place.p === 'local' && defs.has(e.place.id)) return defs.get(e.place.id)!;
        if (e.e === 'const') return typeof e.value === 'number' && Number.isInteger(e.value) && Math.abs(e.value) <= FAR ? { a: 0, c: e.value, terms: [] } : null;
        // What the loop does not change is a term of its own, however it is worked out.
        if (e.e === 'read' || e.e === 'bin') {
            if (invariant(e, bound) && !readsDefs(e)) return { a: 0, c: 0, terms: [{ k: 1, e }] };
        }
        if (e.e !== 'bin' || !['+', '-', '*'].includes(e.op)) return null;
        const [l, r] = [affine(e.l), affine(e.r)];
        if (!l || !r) return null;
        const plain = (x: Affine): number | null => (x.a === 0 && x.terms.length === 0 ? x.c : null);
        const made = (a: number, c: number, terms: Term[] | null): Affine | null =>
            (terms && a >= 0 && a <= FAR && Math.abs(c) <= FAR && terms.length <= TERMS && terms.every((t) => Math.abs(t.k) <= FAR_TERM) ? { a, c, terms } : null);
        const scaled = (x: Affine, k: number): Affine | null => made(x.a * k, x.c * k, add([], x.terms, k));
        if (e.op === '+') return made(l.a + r.a, l.c + r.c, add(l.terms, r.terms, 1));
        if (e.op === '-') return made(l.a - r.a, l.c - r.c, add(l.terms, r.terms, -1));
        return plain(l) !== null ? scaled(r, plain(l)!) : plain(r) !== null ? scaled(l, plain(r)!) : null;
    };
    const readsDefs = (e: Expr): boolean => (e.e === 'read' ? e.place.p === 'local' && defs.has(e.place.id) : partsOf(e).some(readsDefs));
    const note = (arr: Place, index: Expr): void => {
        if (ignore(index)) return;
        const f = affine(index);
        if (!f || f.a < 1 || arr.p !== 'local' || bound.has(arr.id) || mixed.has(arr.id)) return;
        const r = out.get(arr.id);
        if (r && (r.a !== f.a || key(r.terms) !== key(f.terms))) { out.delete(arr.id); mixed.add(arr.id); return; }
        at.set(index, f);
        out.set(arr.id, r ? { ...r, min: Math.min(r.min, f.c), max: Math.max(r.max, f.c) } : { a: f.a, terms: f.terms, min: f.c, max: f.c });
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
    const stmts = (l: readonly Stmt[], top = false): void => {
        for (const s of l) {
            switch (s.s) {
                case 'store': note(s.arr, s.index); expr(s.index); expr(s.value); break;
                case 'let': case 'assign': {
                    expr(s.value);
                    // A `const` in the body is a local of the function, given its value here.
                    const id = s.s === 'let' ? s.id : s.target.p === 'local' ? s.target.id : null;
                    const f = top && id !== null && id !== v && once.get(id) === 1 ? affine(s.value) : null;
                    if (f) defs.set(id!, f);
                    break;
                }
                case 'do': expr(s.value); break;
                case 'return': if (s.value) expr(s.value); break;
                case 'emit': s.args.forEach(expr); break;
                case 'if': expr(s.cond); stmts(s.then); stmts(s.otherwise); break;
                case 'while': expr(s.cond); stmts(s.body); break;
                case 'throw': expr(s.value); break;
                case 'try': case 'block': bodiesOf(s).forEach((b) => stmts(b)); break;
                case 'rowLoop': stmts(s.body); break;
                default: break;
            }
        }
    };
    stmts(list, true);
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
    const at = new Map<Expr, Affine>();
    const found = uses(s.body, v, ignore, at);
    return found.size > 0 ? { v, op: c.op, bound: c.r, uses: found, at } : null;
}
