// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    listFns.ts
 * @brief   The array methods that call a function, each as a function of the module's own: `(xs, f[, initial])`.
 *
 * @details One for a method, the array's type and what it calls, so a function written where the method is called is
 *          called by its name. Each walks the length the array had at first and passes over holes, but for `find` and
 *          `findIndex`, which take one as undefined, as ECMAScript has them.
 */
import { BOOL, F64, VOID, withNil, type EirFn, type EirType, type Expr, type ListOp, type Local, type Stmt } from './eir';

export type ListMethod = 'forEach' | 'map' | 'filter' | 'some' | 'every' | 'find' | 'findIndex' | 'reduce' | 'sort';

/** What a list method calls: the function's name, its parameters after itself, and what it answers. */
export interface Called {
    readonly name: string;
    /** The function value's type, its first argument. */
    readonly self: EirType;
    readonly params: readonly EirType[];
    readonly ret: EirType;
}

class Body {
    readonly locals: Local[] = [];
    readonly params: Local[] = [];

    param(name: string, type: EirType): Expr { const l = this.add(name, type); this.params.push(l); return this.read(l); }
    add(name: string, type: EirType): Local { const l = { id: this.locals.length, name, type }; this.locals.push(l); return l; }
    read(l: Local): Expr { return { e: 'read', place: { p: 'local', id: l.id }, type: l.type }; }
    let(name: string, value: Expr): [Expr, Stmt] { const l = this.add(name, value.type); return [this.read(l), { s: 'let', id: l.id, value }]; }
}

const num = (value: number): Expr => ({ e: 'const', value, type: F64 });
const bool = (value: boolean): Expr => ({ e: 'const', value, type: BOOL });
const lop = (op: ListOp, args: readonly Expr[], type: EirType): Expr => ({ e: 'lop', op, args, type });
const bin = (op: '+' | '*' | '<' | '>' | '>=', l: Expr, r: Expr): Expr => ({ e: 'bin', op, l, r, type: op === '+' || op === '*' ? F64 : BOOL });
const both = (l: Expr, r: Expr): Expr => ({ e: 'logic', op: '&&', l, r, type: BOOL });
const either = (l: Expr, r: Expr): Expr => ({ e: 'logic', op: '||', l, r, type: BOOL });
const not = (v: Expr): Expr => ({ e: 'not', v, type: BOOL });
const run = (value: Expr): Stmt => ({ s: 'do', value });
const set = (to: Expr, value: Expr): Stmt => ({ s: 'assign', target: (to as Expr & { e: 'read' }).place, value });
const when = (cond: Expr, then: readonly Stmt[], otherwise: readonly Stmt[] = []): Stmt => ({ s: 'if', cond, then, otherwise });
const back = (value: Expr | null): Stmt => ({ s: 'return', value });
const least = (l: Expr, r: Expr): Expr => ({ e: 'call', target: { k: 'math', fn: 'min' }, args: [l, r], type: F64 });

/** `method` over `list`, calling `f`; `out` is what it answers. */
export function listFn(name: string, method: ListMethod, list: EirType & { k: 'list' }, f: Called | null, out: EirType): EirFn {
    const b = new Body();
    const xs = b.param('xs', list);
    const self = f ? b.param('f', f.self) : null;
    const call = (...args: Expr[]): Expr => ({ e: 'call', target: { k: 'fn', name: f!.name }, args: [self!, ...args.slice(0, f!.params.length)], type: f!.ret });
    const body: Stmt[] = [];
    const held = (n: string, v: Expr): Expr => { const [x, s] = b.let(n, v); body.push(s); return x; };
    const initial = method === 'reduce' ? b.param('initial', out) : null;
    const acc = initial ? held('acc', initial) : null;
    const made = method === 'map' || method === 'filter' ? held('out', lop('make', [], out)) : null;
    if (method === 'sort') body.push(...sorted(b, list, xs, f ? (l, r) => bin('>', call(l, r), num(0)) : after(list.elem)));
    const n = method === 'sort' ? null : held('n', lop('length', [xs], F64));
    if (method === 'map') body.push(run(lop('setLength', [made!, n!], VOID)));
    if (n) {
        const i = held('i', num(0));
        const at = lop('at', [xs, i], list.elem);
        const step = set(i, bin('+', i, num(1)));
        const each = ((): Stmt[] => {
            switch (method) {
                case 'forEach': return [run(call(at, i, xs))];
                case 'map': return [run(lop('set', [made!, i, call(at, i, xs)], VOID))];
                case 'some': return [when(call(at, i, xs), [back(bool(true))])];
                case 'every': return [when(call(at, i, xs), [], [back(bool(false))])];
                case 'reduce': return [set(acc!, call(acc!, at, i, xs))];
                case 'filter': { const [x, s] = b.let('x', at); return [s, when(call(x, i, xs), [run(lop('push', [made!, x], F64))])]; }
                default: return [];
            }
        })();
        if (method === 'find' || method === 'findIndex') {
            // Read each time it is asked for: what the function did to the array between is seen by none.
            const plain = lop('get', [xs, i], list.elem);
            const [x, s] = b.let('x', method === 'find' ? lop('get', [xs, i], withNil(list.elem, (list.elem.nil ?? 0) | 1)) : plain);
            const given: Expr = method === 'find' && !(list.elem.nil && list.elem.nil & 1) ? { e: 'as', v: x, type: list.elem } : x;
            body.push({ s: 'while', cond: bin('<', i, n), body: [s, when(call(given, i, xs), [back(method === 'find' ? x : i)]), step] });
        } else {
            body.push({ s: 'while', cond: bin('<', i, n), body: [when(lop('holds', [xs, i], BOOL), each), step] });
        }
    }
    body.push(back(((): Expr | null => {
        switch (method) {
            case 'forEach': return null;
            case 'map': case 'filter': return made;
            case 'some': return bool(false);
            case 'every': return bool(true);
            case 'find': return { e: 'nil', which: 1, type: out };
            case 'findIndex': return num(-1);
            case 'reduce': return acc;
            case 'sort': return xs;
        }
    })()));
    const params = new Set(b.params.map((p) => p.id));
    return { name, params: b.params, locals: b.locals.filter((l) => !params.has(l.id)), body, ret: out };
}

/** Whether `l` comes after `r` where no function says: by their strings' code units. */
function after(elem: EirType): (l: Expr, r: Expr) => Expr {
    const text = (e: Expr): Expr => (elem.k === 'string' ? e : { e: 'strop', op: 'fromNumber', args: [e], type: { k: 'string' } });
    return (l, r) => ({ e: 'strop', op: 'gt', args: [text(l), text(r)], type: BOOL });
}

/** A merge sort of what `xs` holds: stable, undefined after every other element, holes last. */
function sorted(b: Body, list: EirType & { k: 'list' }, xs: Expr, later: (l: Expr, r: Expr) => Expr): Stmt[] {
    const out: Stmt[] = [];
    const held = (n: string, v: Expr, to = out): Expr => { const [x, s] = b.let(n, v); to.push(s); return x; };
    const len = held('len', lop('length', [xs], F64));
    const a = held('a', lop('make', [], list));
    const missing = held('missing', num(0));
    const i = held('i', num(0));
    const step = (x: Expr): Stmt => set(x, bin('+', x, num(1)));
    const x = b.let('x', lop('at', [xs, i], list.elem));
    const keep = run(lop('push', [a, x[0]], F64));
    // Only an array of numbers cannot hold undefined itself.
    const take: Stmt[] = list.elem.k === 'f64' ? [keep] : [when({ e: 'isnil', which: 1, v: x[0], type: BOOL }, [step(missing)], [keep])];
    out.push({ s: 'while', cond: bin('<', i, len), body: [when(lop('holds', [xs, i], BOOL), [x[1], ...take]), step(i)] });
    const n = held('n', lop('length', [a], F64));
    const c = held('c', lop('slice', [a], list));
    const width = held('width', num(1));
    const merge: Stmt[] = [];
    const lo = held('lo', num(0), merge);
    const run1: Stmt[] = [];
    const mid = held('mid', least(bin('+', lo, width), n), run1);
    const hi = held('hi', least(bin('+', lo, bin('*', width, num(2))), n), run1);
    const l = held('l', lo, run1);
    const r = held('r', mid, run1);
    const k = held('k', lo, run1);
    const at = (e: Expr): Expr => lop('at', [a, e], list.elem);
    const left = both(bin('<', l, mid), either(bin('>=', r, hi), not(later(at(l), at(r)))));
    run1.push({ s: 'while', cond: bin('<', k, hi), body: [
        when(left, [run(lop('set', [c, k, at(l)], VOID)), step(l)], [run(lop('set', [c, k, at(r)], VOID)), step(r)]), step(k)] });
    run1.push(set(lo, hi));
    merge.push({ s: 'while', cond: bin('<', lo, n), body: run1 });
    const swap = held('swap', a, merge);
    merge.push(set(a, c), set(c, swap), set(width, bin('*', width, num(2))));
    out.push({ s: 'while', cond: bin('<', width, n), body: merge });
    const j = held('j', num(0));
    out.push({ s: 'while', cond: bin('<', j, n), body: [run(lop('set', [xs, j, at(j)], VOID)), step(j)] });
    if (list.elem.k !== 'f64') {
        const none: Expr = { e: 'as', v: { e: 'nil', which: 1, type: withNil(list.elem, (list.elem.nil ?? 0) | 1) }, type: list.elem };
        out.push({ s: 'while', cond: both(bin('<', j, len), bin('>', missing, num(0))), body: [run(lop('set', [xs, j, none], VOID)), step(j), set(missing, bin('+', missing, num(-1)))] });
    }
    // What is past them were holes: cut off, and grown back.
    out.push(when(bin('<', j, len), [run(lop('setLength', [xs, j], VOID)), run(lop('setLength', [xs, len], VOID))]));
    return out;
}
