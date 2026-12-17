// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    facts.ts
 * @brief   What the range analysis proves, in the terms the C emitter asks.
 *
 * @details For each module function: which locals can be held as an int64 —
 *          every value they ever hold a whole number within 2^53, never NaN or
 *          -0, so the int64 and the double are the same number — and which
 *          array accesses need no test, their index proved a whole number from
 *          0 to the array's length - 1 wherever they run. An expression lowered
 *          in two places (a step copied before a `continue`) has both values'
 *          ranges joined: a fact holds only if it holds at each.
 */
import type { EirFn, Expr, Stmt } from './eir';
import { analyzeModule, insideArray, join, type Range, type Ranges } from './ranges';
import { wholeRange } from './reprs';
import { buildSsa, type SsaFn, type ValueId } from './ssa';

export interface FnFacts {
    /** What `e` can be wherever it runs, or null where it never does. */
    range(e: Expr): Range | null;
    /** Locals held as an integer in C: every value they hold is whole within 2^53, never NaN or -0. */
    readonly intLocals: ReadonlySet<number>;
    /** What a local can hold wherever it is written, or null where it never is. */
    localRange(id: number): Range | null;
    /** Index expressions every access by which is inside its array. */
    readonly insideIndex: ReadonlySet<Expr>;
    /**
     * The function's fast copy, when speculating pays: these facts hold while
     * every guarded write's value is a whole number within ±2^52, never NaN or
     * -0, and a write that is not goes on in the plain copy (codegen.ts).
     */
    readonly speculation: Speculation | null;
}

export interface Speculation {
    range(e: Expr): Range | null;
    localRange(id: number): Range | null;
    /** Every int64 local of the fast copy: the proven ones and the speculated ones. */
    readonly intLocals: ReadonlySet<number>;
    /** The locals only the fast copy holds as int64. */
    readonly speculated: ReadonlySet<number>;
    /** Writes to a speculated local whose value a guard checks before it is stored. */
    readonly guarded: ReadonlySet<Stmt>;
    readonly insideIndex: ReadonlySet<Expr>;
}

/** Each `let` and local `assign` in a body, with the local it writes. */
function localWrites(body: readonly Stmt[], out = new Map<Stmt, number>()): Map<Stmt, number> {
    for (const s of body) {
        if (s.s === 'let') out.set(s, s.id);
        else if (s.s === 'assign' && s.target.p === 'local') out.set(s, s.target.id);
        else if (s.s === 'if') { localWrites(s.then, out); localWrites(s.otherwise, out); }
        else if (s.s === 'while' || s.s === 'rowLoop') localWrites(s.body, out);
    }
    return out;
}

/** Whether evaluating `e` calls a module function, which a guard may not run twice. */
function calls(e: Expr): boolean {
    return JSON.stringify(e).includes('"k":"fn"');
}

/** What each function's facts are under one analysis. */
function factsOf(fn: EirFn, f: SsaFn, r: Ranges): {
    range(e: Expr): Range | null; localRange(id: number): Range | null; intLocals: Set<number>; insideIndex: Set<Expr>;
} {
    const live = (id: number): boolean => r.reachable.has(f.values[id]!.block);
    const range = (e: Expr): Range | null => {
        const ids = (f.exprs.get(e) ?? []).filter(live);
        return ids.length === 0 ? null : ids.map((id) => r.of(id)).reduce(join);
    };
    const localRange = (id: number): Range | null => {
        const ids = (f.locals.get(id) ?? []).filter(live);
        return ids.length === 0 ? null : ids.map((v) => r.of(v)).reduce(join);
    };
    const intLocals = new Set<number>();
    for (const l of fn.locals) {
        if (l.type.k !== 'f64') continue;
        const ids = (f.locals.get(l.id) ?? []).filter(live);
        if (ids.length > 0 && ids.every((id) => wholeRange(r.of(id)))) intLocals.add(l.id);
    }
    // One index may serve a read and a store (`a[i] += x`): all of its accesses together.
    const byIndex = new Map<Expr, number[]>();
    const add = (index: Expr, ids: readonly number[]): void => {
        byIndex.set(index, [...(byIndex.get(index) ?? []), ...ids]);
    };
    for (const [e, ids] of f.exprs) if (e.e === 'index') add(e.index, ids);
    for (const [s, ids] of f.stores) if (s.s === 'store') add(s.index, ids);
    const insideIndex = new Set<Expr>();
    for (const [index, all] of byIndex) {
        const ids = all.filter(live);
        if (ids.length > 0 && ids.every((id) => {
            const a = f.values[id]!;
            return insideArray(r.of(a.args[1]!), a.args[0]!);
        })) insideIndex.add(index);
    }
    return { range, localRange, intLocals, insideIndex };
}

/** The facts of every function in a module, with each one's speculation. */
export function moduleFacts(fns: ReadonlyMap<string, EirFn>): Map<string, FnFacts> {
    const ssa = new Map<string, SsaFn>([...fns].map(([n, f]) => [n, buildSsa(f)]));
    const proven = analyzeModule(ssa);
    const plain = new Map([...fns].map(([n, fn]) => [n, factsOf(fn, ssa.get(n)!, proven.get(n)!)]));

    // Candidates: locals every value of which is whole and never -0 already, but
    // which may be NaN, an outside read or past 2^53 — what a guard can rule out.
    const writes = new Map([...fns].map(([n, fn]) => [n, localWrites(fn.body)]));
    let candidates = new Map<string, Set<number>>();
    for (const [n, fn] of fns) {
        const f = ssa.get(n)!;
        const r = proven.get(n)!;
        const set = new Set<number>();
        const unsafe = new Set([...writes.get(n)!].filter(([st]) => calls((st as { value: Expr }).value)).map(([, id]) => id));
        for (const l of fn.locals) {
            if (l.type.k !== 'f64' || plain.get(n)!.intLocals.has(l.id) || unsafe.has(l.id)) continue;
            const ids = (f.locals.get(l.id) ?? []).filter((id) => r.reachable.has(f.values[id]!.block));
            if (ids.length > 0 && ids.every((id) => !r.of(id).frac && !r.of(id).negz)) set.add(l.id);
        }
        if (set.size > 0) candidates.set(n, set);
    }
    // Assume each candidate's writes; keep the candidates that come out whole, and
    // again, until the set holds still. The analysis the facts come from assumes
    // exactly the speculated locals' writes, each of which a guard checks.
    const assumeOf = (sets: ReadonlyMap<string, ReadonlySet<number>>): Map<string, Set<ValueId>> => new Map([...sets].map(([n, set]) => {
        const f = ssa.get(n)!;
        const ids = new Set<ValueId>();
        for (const [st, id] of writes.get(n)!) if (set.has(id)) for (const v of f.writes.get(st) ?? []) ids.add(v);
        return [n, ids] as const;
    }));
    let spec = proven;
    for (let round = 0; ; round++) {
        if (candidates.size === 0) break;
        if (round === 8) { candidates = new Map(); break; }
        spec = analyzeModule(ssa, assumeOf(candidates));
        const next = new Map<string, Set<number>>();
        for (const [n, set] of candidates) {
            const whole = factsOf(fns.get(n)!, ssa.get(n)!, spec.get(n)!).intLocals;
            const kept = new Set([...set].filter((id) => whole.has(id)));
            if (kept.size > 0) next.set(n, kept);
        }
        const same = next.size === candidates.size && [...next].every(([n, s2]) => s2.size === candidates.get(n)!.size);
        candidates = next;
        if (same) break;
    }

    const out = new Map<string, FnFacts>();
    for (const [name, fn] of fns) {
        const base = plain.get(name)!;
        const speculated = candidates.get(name);
        let speculation: Speculation | null = null;
        if (speculated && speculated.size > 0) {
            const f = ssa.get(name)!;
            const r = spec.get(name)!;
            const sf = factsOf(fn, f, r);
            const guarded = new Set<Stmt>();
            for (const [st, id] of writes.get(name)!) {
                if (speculated.has(id) && (f.writes.get(st) ?? []).some((v) => r.assumed.has(v))) guarded.add(st);
            }
            speculation = {
                range: sf.range, localRange: sf.localRange, insideIndex: sf.insideIndex, guarded, speculated,
                intLocals: new Set([...base.intLocals, ...speculated]),
            };
        }
        out.set(name, { ...base, speculation });
    }
    return out;
}
