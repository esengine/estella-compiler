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
import type { EirFn, Expr } from './eir';
import { analyzeModule, insideArray, join, type Range } from './ranges';
import { buildSsa, type SsaFn } from './ssa';

export interface FnFacts {
    /** What `e` can be wherever it runs, or null where it never does. */
    range(e: Expr): Range | null;
    /** Locals held as an int64 in C. */
    readonly intLocals: ReadonlySet<number>;
    /** Index expressions every access by which is inside its array. */
    readonly insideIndex: ReadonlySet<Expr>;
}

/** A whole number within 2^53, never NaN, -0 or an outside read: an int64 holds it exactly. */
export function wholeRange(r: Range): boolean {
    return !r.frac && !r.nan && !r.negz && !r.undef && r.lo >= -(2 ** 53) && r.hi <= 2 ** 53;
}

/** The facts of every function in a module. */
export function moduleFacts(fns: ReadonlyMap<string, EirFn>): Map<string, FnFacts> {
    const ssa = new Map<string, SsaFn>([...fns].map(([n, f]) => [n, buildSsa(f)]));
    const ranges = analyzeModule(ssa);
    const out = new Map<string, FnFacts>();
    for (const [name, fn] of fns) {
        const f = ssa.get(name)!;
        const r = ranges.get(name)!;
        const live = (id: number): boolean => r.reachable.has(f.values[id]!.block);
        const range = (e: Expr): Range | null => {
            const ids = (f.exprs.get(e) ?? []).filter(live);
            return ids.length === 0 ? null : ids.map((id) => r.of(id)).reduce(join);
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
        out.set(name, { range, intLocals, insideIndex });
    }
    return out;
}
