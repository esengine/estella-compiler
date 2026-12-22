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
import { bodiesOf, BUF_THROWS, BUF_WRITES, COLL_WRITES, eachExpr, exprsOf, nativeElem, partsOf, STR_RECEIVER_OPS, type EirFn, type Expr, type Place, type Stmt } from './eir';

/** The functions of a module that may write memory a caller sees, that may throw, and that do neither. */
export interface Effects {
    readonly writes: ReadonlySet<string>;
    readonly throws: ReadonlySet<string>;
    /** Among those that may throw, the ones that throw a value of the program's own: a caller can tell which came first. */
    readonly raises: ReadonlySet<string>;
    readonly pure: ReadonlySet<string>;
}

/** What a function does itself, and whom it calls. */
interface Own {
    writes: boolean;
    throws: boolean;
    raises: boolean;
    calls: Set<string>;
}

/** The array operations that change the array they are given. */
const LIST_WRITES = new Set(['set', 'setLength', 'push', 'pop', 'fill']);

/**
 * A module's functions' effects. `undefStrings`: a string of the module may be undefined or null
 * and a method of one throws (STR_RECEIVER_OPS); left out, it is read from the functions' types.
 * `mayBeNothing`: what the ranges leave of an object being undefined or null where a function reads it (facts.ts).
 */
export function moduleEffects(fns: ReadonlyMap<string, EirFn>, undefStrings?: boolean, mayBeNothing: (fn: string, e: Expr) => boolean = () => true): Effects {
    const strings = undefStrings ?? JSON.stringify([...fns.values()]).match(/"k":"list","elem":\{"k":"string"|"k":"string","nil"/) !== null;
    const own = new Map<string, Own>();
    for (const [name, f] of fns) own.set(name, ownEffects(f, strings, (e) => mayBeNothing(name, e)));
    const writes = new Set([...own].filter(([, o]) => o.writes).map(([n]) => n));
    const throws = new Set([...own].filter(([, o]) => o.throws).map(([n]) => n));
    const raises = new Set([...own].filter(([, o]) => o.raises).map(([n]) => n));
    for (let grew = true; grew;) {
        grew = false;
        for (const [name, o] of own) {
            const callees = [...o.calls];
            if (!writes.has(name) && callees.some((c) => writes.has(c) || !fns.has(c))) { writes.add(name); grew = true; }
            if (!throws.has(name) && callees.some((c) => throws.has(c))) { throws.add(name); grew = true; }
            if (!raises.has(name) && callees.some((c) => raises.has(c))) { raises.add(name); grew = true; }
        }
    }
    const pure = new Set([...fns.keys()].filter((n) => !writes.has(n) && !throws.has(n)));
    return { writes, throws, raises, pure };
}

function ownEffects(f: EirFn, strings: boolean, mayBeNothing: (e: Expr) => boolean): Own {
    const o: Own = { writes: false, throws: false, raises: false, calls: new Set() };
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
                if ((e.op === 'get' || e.op === 'set') && mayBeNothing(e.args[0]!)) o.throws = true;
                if (e.op === 'set') o.writes = true;
                break;
            case 'needs': if (mayBeNothing(e.v)) o.throws = true; break;
            // JS may do anything, and call back in.
            case 'host': o.writes = o.throws = o.raises = true; break;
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
                case 'throw': o.throws = o.raises = true; expr(s.value); break;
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

/** Of each operation on a typed array, the arguments it only reads: the array and, for `setAll`, its source. */
const BUF_READS: Readonly<Record<string, readonly number[]>> = { get: [0], length: [0], copy: [0], slice: [0], same: [0, 1], setAll: [1] };

/**
 * The parameters of each function that hold an array it never writes, nor lets anything else write: each use of
 * one reads an element or the length, compares it, returns it, or hands it to a parameter of the same kind. What a
 * wrapper copied in need not be copied back. Any other use, an alias in a local, a field or a closure among them,
 * takes the parameter out.
 */
export function readOnlyParams(fns: ReadonlyMap<string, EirFn>): Map<string, Set<number>> {
    // While callees are asked, one that returns its parameter does not count: its caller may write what it is given back.
    const ro = new Map([...fns].map(([n, f]) => [n, new Set(f.params.flatMap((p, i) => (p.type.k === 'array' || p.type.k === 'buf' ? [i] : [])))]));
    for (let shrank = true; shrank;) {
        shrank = false;
        for (const [n, f] of fns) {
            for (const i of [...ro.get(n)!]) {
                if (readsOnly(f, f.params[i]!.id, ro, false)) continue;
                ro.get(n)!.delete(i);
                shrank = true;
            }
        }
    }
    return new Map([...fns].map(([n, f]) => [n, new Set(f.params.flatMap((p, i) => ((p.type.k === 'array' || p.type.k === 'buf') && readsOnly(f, p.id, ro, true) ? [i] : [])))]));
}

function readsOnly(f: EirFn, id: number, ro: ReadonlyMap<string, ReadonlySet<number>>, returned: boolean): boolean {
    const mine = (p: Place): boolean => (p.p === 'local' ? p.id === id : mine(p.base));
    /** Whether `e` uses the array only as said, `allowed` where `e` itself may be it. */
    const expr = (e: Expr, allowed: boolean): boolean => {
        if (e.e === 'read') return !mine(e.place) || allowed;
        if (e.e === 'as' || e.e === 'view') return expr(e.v, allowed);
        const parts = partsOf(e);
        const may = (k: number): boolean => {
            if (e.e === 'isnil' || e.e === 'nileq') return true;
            if (e.e === 'bop') return BUF_READS[e.op]?.includes(k) ?? false;
            if (e.e === 'call') return e.target.k === 'fn' && (ro.get(e.target.name)?.has(k) ?? false);
            return false;
        };
        return parts.every((x, k) => expr(x, may(k)));
    };
    const list = (stmts: readonly Stmt[]): boolean => stmts.every((s) => {
        if (s.s === 'store' && mine(s.arr)) return false;
        if (s.s === 'assign' && mine(s.target)) return false;
        if (s.s === 'random' || s.s === 'emit' || s.s === 'rowLoop') return false;
        const ok = s.s === 'return' && s.value ? expr(s.value, returned) : exprsOf(s).every((e) => expr(e, false));
        return ok && bodiesOf(s).every(list);
    });
    return list(f.body);
}

/** What a function, with all it calls, may write of what it is handed: what a wrapper reads back of the copies it made. */
export interface Written {
    /** Fields, as `Shape.field`. */
    readonly fields: ReadonlySet<string>;
    /** Kinds of array and collection: `l` of numbers, `S` of strings, `L:Shape`, `A` any other; `T` a Set or a Map; `b` typed arrays. */
    readonly kinds: ReadonlySet<string>;
    /** It asks something of JS, which may write anything. */
    readonly any: boolean;
}

/** Of each function (see Written). */
export function writtenKinds(fns: ReadonlyMap<string, EirFn>): Map<string, Written> {
    const out = new Map<string, { fields: Set<string>; kinds: Set<string>; any: boolean }>();
    const calls = new Map<string, Set<string>>();
    for (const [name, f] of fns) {
        const w = { fields: new Set<string>(), kinds: new Set<string>(), any: f.host !== undefined };
        const to = new Set<string>();
        const visit = (e: Expr): void => eachExpr(e, (x) => {
            if (x.e === 'host') w.any = true;
            if (x.e === 'call' && x.target.k === 'fn') to.add(x.target.name);
            const on = 'args' in x ? x.args[0]?.type : undefined;
            if (x.e === 'oop' && x.op === 'set' && on?.k === 'obj') w.fields.add(`${on.name}.${x.field}`);
            if (x.e === 'lop' && LIST_WRITES.has(x.op) && on?.k === 'list') w.kinds.add(!nativeElem(on.elem) ? 'A' : on.elem.k === 'obj' ? `L:${on.elem.name}` : on.elem.k === 'string' ? 'S' : 'l');
            if (x.e === 'cop' && COLL_WRITES.has(x.op)) w.kinds.add('T');
            if (x.e === 'bop' && BUF_WRITES.has(x.op)) w.kinds.add('b');
        });
        const list = (stmts: readonly Stmt[]): void => stmts.forEach((s) => { if (s.s === 'store') w.kinds.add('b'); exprsOf(s).forEach(visit); bodiesOf(s).forEach(list); });
        list(f.body);
        out.set(name, w);
        calls.set(name, to);
    }
    for (let grew = true; grew;) {
        grew = false;
        for (const [name, w] of out) {
            for (const to of calls.get(name)!) {
                const t = out.get(to);
                const before = w.fields.size + w.kinds.size + (w.any ? 1 : 0);
                if (!t || t.any) w.any = true;
                t?.fields.forEach((x) => w.fields.add(x));
                t?.kinds.forEach((x) => w.kinds.add(x));
                if (w.fields.size + w.kinds.size + (w.any ? 1 : 0) !== before) grew = true;
            }
        }
    }
    return out;
}
