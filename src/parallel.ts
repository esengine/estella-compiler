// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    parallel.ts
 * @brief   Counted loops whose passes are independent, so they may run at once.
 *
 * @details `while (i < X) { ...; i = i + 1 }` whose passes touch nothing in
 *          common: each array it writes is written only at `i + c` and read
 *          only there, with one c per array; every local it writes is declared
 *          in its body, so no value carries from one pass to the next (a sum
 *          does, and stays serial: its additions in another order are another
 *          number); and it neither leaves early nor calls a function that could
 *          write anything. Two of its arrays may still be one buffer: the
 *          emitter tests that they do not overlap before it runs the passes on
 *          several threads, and runs the loop as written when they do.
 */
import type { Expr, Stmt } from './eir';
import { invariant, isStep, offsetOf, written } from './loops';

export interface ParallelLoop {
    /** The counter. */
    readonly v: number;
    readonly op: '<' | '<=';
    readonly bound: Expr;
    /** Each array the loop writes, with the one offset from the counter it writes and reads at. */
    readonly writes: ReadonlyMap<number, number>;
    /** The arrays it only reads. */
    readonly reads: ReadonlySet<number>;
    /** The locals each pass has its own of: the counter, and every local declared in the body. */
    readonly privates: ReadonlySet<number>;
    /** Whether a loop runs inside the body: work enough per pass to share out fewer passes. */
    readonly nested: boolean;
}

/** The loop as one whose passes may run at once, or null. `intLocal` says which locals are whole numbers. */
export function parallelLoop(
    s: Stmt & { s: 'while' },
    intLocal: (id: number) => boolean,
    /** Functions that write nothing (no array, no field), so a pass may call one. */
    pure: (fn: string) => boolean = () => false,
): ParallelLoop | null {
    const c = s.cond;
    if (c.e !== 'bin' || (c.op !== '<' && c.op !== '<=')) return null;
    if (c.l.e !== 'read' || c.l.place.p !== 'local' || !intLocal(c.l.place.id)) return null;
    const v = c.l.place.id;
    const last = s.body[s.body.length - 1];
    if (!last || !isStep(last, v)) return null;
    const body = s.body.slice(0, -1);
    if (written(body).has(v) || !invariant(c.r, written(s.body))) return null;

    const lets = new Set<number>();
    const collect = (list: readonly Stmt[]): void => {
        for (const st of list) {
            if (st.s === 'let') lets.add(st.id);
            else if (st.s === 'if') { collect(st.then); collect(st.otherwise); }
            else if (st.s === 'while') collect(st.body);
        }
    };
    collect(body);

    const writes = new Map<number, number>();
    const loads: { arr: number; index: Expr }[] = [];
    /** Arrays handed to a called function: it may read any element of them. */
    const passed = new Set<number>();
    let nested = false;
    let ok = true;
    const expr = (e: Expr): void => {
        if (!ok) return;
        // A string's or an array's count is not atomic: no thread may share one, read, written or made.
        if (e.type.k === 'string' || e.type.k === 'list' || e.type.k === 'obj') { ok = false; return; }
        switch (e.e) {
            case 'call':
                if (e.target.k === 'fn') {
                    if (!pure(e.target.name)) { ok = false; break; }
                    for (const a of e.args) if (a.e === 'read' && a.place.p === 'local' && a.type.k === 'array') passed.add(a.place.id);
                }
                e.args.forEach(expr);
                break;
            case 'object': case 'text': case 'strop': case 'lop': case 'oop': ok = false; break;
            case 'index':
                if (e.arr.p !== 'local') { ok = false; break; }
                loads.push({ arr: e.arr.id, index: e.index });
                expr(e.index);
                break;
            case 'bin': case 'logic': expr(e.l); expr(e.r); break;
            case 'neg': case 'not': expr(e.v); break;
            case 'select': expr(e.cond); expr(e.then); expr(e.otherwise); break;
            default: break;
        }
    };
    /** `depth` 0 is this loop's own body: a `break` or `continue` there leaves or skips a pass. */
    const walk = (list: readonly Stmt[], depth: number): void => {
        for (const st of list) {
            if (!ok) return;
            switch (st.s) {
                case 'let': expr(st.value); break;
                case 'assign':
                    // A local from outside the body would carry a value between passes.
                    if (st.target.p !== 'local' || !lets.has(st.target.id)) { ok = false; break; }
                    expr(st.value);
                    break;
                case 'store': {
                    const at = st.arr.p === 'local' ? offsetOf(st.index, v) : null;
                    if (at === null || st.arr.p !== 'local') { ok = false; break; }
                    const was = writes.get(st.arr.id);
                    if (was !== undefined && was !== at) { ok = false; break; }
                    writes.set(st.arr.id, at);
                    expr(st.index);
                    expr(st.value);
                    break;
                }
                case 'if': expr(st.cond); walk(st.then, depth); walk(st.otherwise, depth); break;
                case 'while': nested = true; expr(st.cond); walk(st.body, depth + 1); break;
                case 'break': case 'continue': if (depth === 0) ok = false; break;
                default: ok = false; break;
            }
        }
    };
    walk(body, 0);
    if (!ok) return null;
    const reads = new Set<number>();
    for (const a of passed) {
        if (writes.has(a)) return null;
        reads.add(a);
    }
    for (const l of loads) {
        const at = writes.get(l.arr);
        if (at === undefined) reads.add(l.arr);
        else if (offsetOf(l.index, v) !== at) return null;
    }
    return { v, op: c.op, bound: c.r, writes, reads, privates: new Set([v, ...lets]), nested };
}

/**
 * The functions that write nothing a caller could see — no array element, no
 * field of an object they were given — and call only such functions.
 */
export function pureFunctions(fns: ReadonlyMap<string, { readonly body: readonly Stmt[] }>): Set<string> {
    const writes = (list: readonly Stmt[]): boolean => list.some((st) => st.s === 'store'
        || (st.s === 'assign' && st.target.p === 'field')
        || (st.s === 'if' && (writes(st.then) || writes(st.otherwise)))
        || ((st.s === 'while' || st.s === 'rowLoop') && writes(st.body)));
    const callees = (f: { readonly body: readonly Stmt[] }): string[] => {
        const out: string[] = [];
        JSON.stringify(f.body, (_k, v: unknown) => {
            const c = v as { e?: string; target?: { k: string; name?: string } } | null;
            if (c && c.e === 'call' && c.target?.k === 'fn') out.push(c.target.name!);
            return v;
        });
        return out;
    };
    // An array changed in place is a write too: `xs.push(v)`, as a statement or inside a value; and a field of
    // an object read or written, which may throw: no thread may throw.
    const changesArray = (f: { readonly body: readonly Stmt[] }): boolean => {
        let found = false;
        JSON.stringify(f.body, (_k, v: unknown) => {
            const c = v as { e?: string; op?: string } | null;
            if (c && ((c.e === 'lop' && ['set', 'setLength', 'push', 'pop', 'fill'].includes(c.op!)) || (c.e === 'oop' && c.op !== 'same' && c.op !== 'isUndefined'))) found = true;
            return v;
        });
        return found;
    };
    const pure = new Set([...fns].filter(([, f]) => !writes(f.body) && !changesArray(f)).map(([n]) => n));
    for (let changed = true; changed;) {
        changed = false;
        for (const n of [...pure]) {
            if (callees(fns.get(n)!).some((c) => !pure.has(c))) { pure.delete(n); changed = true; }
        }
    }
    return pure;
}

/** A row loop whose rows are independent, and what its body needs carried in. */
export interface ParallelRows {
    /** The locals each row has its own of: every one declared in the body. */
    readonly lets: ReadonlySet<number>;
}

/**
 * A row loop whose rows may run at once: each writes only its own components
 * and locals declared in the body. No command, event, call or random draw
 * (records and draws are in row order), no resource written, no other query
 * walked (it could read a row being written), no `break` or `return`.
 */
export function parallelRows(s: Stmt & { s: 'rowLoop' }): ParallelRows | null {
    const binds = new Set(s.binds);
    const lets = new Set<number>();
    let ok = true;
    const expr = (e: Expr): void => {
        if (!ok) return;
        // A string's or an array's count is not atomic: no thread may share one, read, written or made.
        if (e.type.k === 'string' || e.type.k === 'list' || e.type.k === 'obj') { ok = false; return; }
        switch (e.e) {
            case 'call': if (e.target.k === 'fn') ok = false; else e.args.forEach(expr); break;
            case 'bin': case 'logic': expr(e.l); expr(e.r); break;
            case 'neg': case 'not': expr(e.v); break;
            case 'select': expr(e.cond); expr(e.then); expr(e.otherwise); break;
            case 'index': case 'len': case 'object': case 'text': case 'strop': case 'lop': case 'oop': ok = false; break;
            default: break;
        }
    };
    const walk = (list: readonly Stmt[], depth: number): void => {
        for (const st of list) {
            if (!ok) return;
            switch (st.s) {
                case 'let': lets.add(st.id); expr(st.value); break;
                case 'assign': {
                    const root = st.target.p === 'local' ? st.target.id : st.target.base.p === 'local' ? st.target.base.id : -1;
                    const mine = st.target.p === 'local' ? lets.has(root) : binds.has(root) && st.target.base.p === 'local';
                    if (!mine) { ok = false; break; }
                    expr(st.value);
                    break;
                }
                case 'if': expr(st.cond); walk(st.then, depth); walk(st.otherwise, depth); break;
                case 'while': expr(st.cond); walk(st.body, depth + 1); break;
                case 'continue': break;
                case 'break': if (depth === 0) ok = false; break;
                default: ok = false; break;
            }
        }
    };
    walk(s.body, 0);
    return ok ? { lets } : null;
}
