// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    effects.ts
 * @brief   What a module's functions may do beyond computing their answer: write memory a caller sees, or throw.
 *
 * @details One answer, which every pass that cares asks: the emitter orders a call that writes before the
 *          operands it could change, and tests for a throw after a call that may throw; a loop runs on threads
 *          only when every call in it does neither (no thread may write what another reads, or leave by a
 *          throw). Each function's own effects, then its callers', to a fixpoint: calls may go around a cycle.
 */
import { BUF_THROWS, BUF_WRITES, COLL_WRITES, partsOf, STR_RECEIVER_OPS, type EirFn, type Expr, type Stmt } from './eir';

/** The functions of a module that may write memory a caller sees, that may throw, and that do neither. */
export interface Effects {
    readonly writes: ReadonlySet<string>;
    readonly throws: ReadonlySet<string>;
    readonly pure: ReadonlySet<string>;
}

/** What a function does itself, and whom it calls. */
interface Own {
    writes: boolean;
    throws: boolean;
    calls: Set<string>;
}

/** The array operations that change the array they are given. */
const LIST_WRITES = new Set(['set', 'setLength', 'push', 'pop', 'fill']);

/**
 * A module's functions' effects. `undefStrings`: a string of the module may be undefined or null
 * and a method of one throws (STR_RECEIVER_OPS); left out, it is read from the functions' types.
 */
export function moduleEffects(fns: ReadonlyMap<string, EirFn>, undefStrings?: boolean): Effects {
    const strings = undefStrings ?? JSON.stringify([...fns.values()]).match(/"k":"list","elem":\{"k":"string"|"k":"string","nil"/) !== null;
    const own = new Map<string, Own>();
    for (const [name, f] of fns) own.set(name, ownEffects(f, strings));
    const writes = new Set([...own].filter(([, o]) => o.writes).map(([n]) => n));
    const throws = new Set([...own].filter(([, o]) => o.throws).map(([n]) => n));
    for (let grew = true; grew;) {
        grew = false;
        for (const [name, o] of own) {
            const callees = [...o.calls];
            if (!writes.has(name) && callees.some((c) => writes.has(c) || !fns.has(c))) { writes.add(name); grew = true; }
            if (!throws.has(name) && callees.some((c) => throws.has(c))) { throws.add(name); grew = true; }
        }
    }
    const pure = new Set([...fns.keys()].filter((n) => !writes.has(n) && !throws.has(n)));
    return { writes, throws, pure };
}

function ownEffects(f: EirFn, strings: boolean): Own {
    const o: Own = { writes: false, throws: false, calls: new Set() };
    const expr = (e: Expr): void => {
        switch (e.e) {
            case 'call':
                if (e.target.k === 'fn') o.calls.add(e.target.name);
                break;
            case 'lop':
                if (LIST_WRITES.has(e.op)) o.writes = true;
                break;
            case 'cop':
                if (COLL_WRITES.has(e.op)) o.writes = true;
                break;
            case 'oop':
                // A field of undefined throws; a field written is a write a caller holding the object sees.
                if (e.op === 'get' || e.op === 'set') o.throws = true;
                if (e.op === 'set') o.writes = true;
                break;
            case 'needs': o.throws = true; break;
            // JS may do anything, and call back in.
            case 'host': o.writes = o.throws = true; break;
            case 'bop':
                if (BUF_WRITES.has(e.op)) o.writes = true;
                if (BUF_THROWS.has(e.op)) o.throws = true;
                break;
            case 'strop':
                if (strings && STR_RECEIVER_OPS.has(e.op)) o.throws = true;
                break;
            default:
                break;
        }
        walkExpr(e, expr);
    };
    const stmts = (list: readonly Stmt[]): void => {
        for (const s of list) {
            switch (s.s) {
                case 'store': o.writes = true; expr(s.index); expr(s.value); break;
                case 'assign': if (s.target.p === 'field') o.writes = true; expr(s.value); break;
                case 'let': case 'do': expr(s.value); break;
                case 'return': if (s.value) expr(s.value); break;
                case 'if': expr(s.cond); stmts(s.then); stmts(s.otherwise); break;
                case 'while': expr(s.cond); stmts(s.body); break;
                case 'throw': o.throws = true; expr(s.value); break;
                case 'try': stmts(s.body); stmts(s.handler); break;
                case 'block': stmts(s.body); break;
                case 'rowLoop': stmts(s.body); break;
                case 'emit': o.writes = true; s.args.forEach(expr); break;
                case 'random': o.writes = true; break;
                default: break;
            }
        }
    };
    stmts(f.body);
    return o;
}

/** Each expression directly inside `e`. */
function walkExpr(e: Expr, visit: (x: Expr) => void): void {
    switch (e.e) {
        case 'bin': case 'logic': visit(e.l); visit(e.r); break;
        case 'neg': case 'not': visit(e.v); break;
        case 'select': visit(e.cond); visit(e.then); visit(e.otherwise); break;
        case 'index': visit(e.index); break;
        case 'object': e.fields.forEach(([, v]) => visit(v)); break;
        case 'as': case 'isnil': case 'nileq': case 'bind': case 'needs': case 'seq': case 'view': case 'cast': case 'mix': case 'pick': case 'is': case 'mop': case 'bop': case 'host': partsOf(e).forEach(visit); break;
        case 'call': case 'strop': case 'lop': case 'cop': case 'oop': e.args.forEach(visit); break;
        default: break;
    }
}
