// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    pourFns.ts
 * @brief   What one collection holds put into another, as a function of the module's own: `(from, into) -> into`.
 *
 * @details `[...xs]`, `new Set(xs)`, `new Map(m)`, `Object.keys(t)` and `{ ...t }` are each one of these. A table is
 *          read in the order an object lists its keys, and a list by index: its holes are undefined, which an array of
 *          numbers cannot hold and throws for.
 */
import { BOOL, F64, VOID, withNil, type EirFn, type EirType, type Expr, type Local, type Stmt } from './eir';

/** Which part of each entry is taken: a list's and a Set's elements are their `keys`. */
export type Taken = 'keys' | 'values' | 'entries';

const STRING: EirType = { k: 'string' };

/** The function that pours `from`'s `taken` into an `into`. */
export function pourFn(name: string, from: EirType, taken: Taken, into: EirType): EirFn {
    const locals: Local[] = [];
    const local = (n: string, type: EirType): Expr => { locals.push({ id: locals.length, name: n, type }); return { e: 'read', place: { p: 'local', id: locals.length - 1 }, type }; };
    const id = (e: Expr): number => ((e as Expr & { e: 'read' }).place as { id: number }).id;
    const given = local('from', from), to = local('into', into);
    const body: Stmt[] = [];
    const held = (n: string, value: Expr): Expr => { const x = local(n, value.type); body.push({ s: 'let', id: id(x), value }); return x; };
    const table = from.k === 'map' && from.table === true;
    const src = table ? held('own', { e: 'cop', op: 'copy', args: [given], type: from }) : given;
    const i = held('i', { e: 'const', value: 0, type: F64 });
    const step: Stmt = { s: 'assign', target: { p: 'local', id: id(i) }, value: { e: 'bin', op: '+', l: i, r: { e: 'const', value: 1, type: F64 }, type: F64 } };
    // A list poured into itself (`xs.push(...xs)`) ends where it did when it was read.
    const many: Expr = from.k === 'list' ? held('n', { e: 'lop', op: 'length', args: [src], type: F64 }) : { e: 'cop', op: 'slots', args: [src], type: F64 };
    const at = (op: 'keyAt' | 'valueAt', type: EirType): Expr => ({ e: 'cop', op, args: [src, i], type });
    const key = (): Expr => {
        if (from.k !== 'map') return at('keyAt', (from as { key: EirType }).key);
        // An object's keys are strings, whatever they were given as.
        return table && from.key.k === 'f64' && into.k !== 'map' ? { e: 'strop', op: 'fromNumber', args: [at('keyAt', F64)], type: STRING } : at('keyAt', from.key);
    };
    const value = (): Expr => at('valueAt', (from as { value: EirType }).value);
    const one = (): Expr => {
        if (from.k !== 'list') return taken === 'values' ? value() : key();
        if (from.elem.k !== 'f64') return { e: 'lop', op: 'get', args: [src, i], type: from.elem };
        return { e: 'needs', v: { e: 'lop', op: 'get', args: [src, i], type: withNil(F64, 1) }, name: 'element', type: F64 };
    };
    const put = ((): Expr => {
        if (into.k === 'map') return { e: 'cop', op: 'set', args: [to, key(), value()], type: VOID };
        if (into.k === 'set') return { e: 'cop', op: 'add', args: [to, one()], type: VOID };
        const elem = (into as { elem: EirType }).elem;
        const pair: Expr = { e: 'object', fields: [['0', key()], ['1', value()]], type: elem as EirType & { k: 'obj' } };
        return { e: 'lop', op: 'push', args: [to, taken === 'entries' ? pair : one()], type: F64 };
    })();
    const live: Expr = { e: 'cop', op: 'liveAt', args: [src, i], type: BOOL };
    const run: Stmt = { s: 'do', value: put };
    body.push({
        s: 'while', cond: { e: 'bin', op: '<', l: i, r: many, type: BOOL },
        body: [from.k === 'list' ? run : { s: 'if', cond: live, then: [run], otherwise: [] }, step],
    }, { s: 'return', value: to });
    return { name, params: locals.slice(0, 2), locals: locals.slice(2), body, ret: into };
}
