// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    host.ts
 * @brief   What compiled code asks of an object JS holds: a field, a method, a function called.
 *
 * @details An object of a type this layer cannot hold stays in JS, and compiled code has a value that stands for it
 *          (`HOST`): one for each object, so two are the same where the objects are. Everything done with one is a
 *          function of its own, `%host ...`, whose body is the one `host` expression: to the rest of the compiler a
 *          call that may write anything and may throw. In C it calls an import, which the wrapper (build.ts) makes.
 *
 *          Numbers, booleans, strings, nothing and such objects cross. What JS answers is held to the type TypeScript
 *          gives it: another kind of value there is a TypeError.
 */
import { ERROR_CLASS, KIND, typeName, withNil, type EirFn, type EirType, type Expr, type Local } from './eir';

/**
 * `get` of a field named or given, `set` likewise, `call` of a method, `apply` of a function; `module` a variable the
 * module exports, `global` one of the host's (`console`); `typeof` and `isArray` of one.
 */
export type HostOp = 'get' | 'set' | 'call' | 'apply' | 'module' | 'global' | 'typeof' | 'isArray';
export interface HostCall { readonly op: HostOp; /** The field, method or variable; none where it is given as an argument. */ readonly name?: string }

/** The shape of what stands for an object JS holds: its number among them. */
export const HOST_SHAPE = 'Host';
export const HOST: EirType & { k: 'obj' } = { k: 'obj', name: HOST_SHAPE };
export const isHostType = (t: EirType | null | undefined): boolean => t?.k === 'obj' && t.name === HOST_SHAPE;
/** The field of an Error's shape that holds what JS threw, where JS did. */
export const HOST_ERROR = '%host';

/** Whether a value of `t` may be handed to JS, or taken from it, as itself. */
export const crossesToHost = (t: EirType): boolean => t.k === 'f64' || t.k === 'bool' || t.k === 'string' || isHostType(t)
    || (t.k === 'mix' && !t.open && t.of.every((x) => x.k === 'f64' || x.k === 'bool' || x.k === 'string'));

/** The function that asks `call` of JS with arguments of `types`, answered as a `ret`. */
export function hostFn(call: HostCall, types: readonly EirType[], ret: EirType): EirFn {
    const params = types.map((type, id): Local => ({ id, name: `a${id}`, type }));
    const args = params.map((p): Expr => ({ e: 'read', place: { p: 'local', id: p.id }, type: p.type }));
    const value: Expr = { e: 'host', ...call, args, type: ret };
    return {
        name: `%host ${call.op} ${call.name ?? ''}(${types.map(typeName).join(', ')}): ${typeName(ret)}`, params, locals: [], host: call, ret,
        body: ret.k === 'void' ? [{ s: 'do', value }, { s: 'return', value: null }] : [{ s: 'return', value }],
    };
}

let namespace: Record<string, unknown> = {};
/** The module whose variables `module` reads where a function is interpreted. */
export function setHostModule(ns: Record<string, unknown>): void { namespace = ns; }

/** `call` done, as the wrapper does it. */
export function hostDone({ op, name }: HostCall, a: readonly unknown[], ret: EirType): unknown {
    const of = a[0] as Record<string, unknown> & ((...x: unknown[]) => unknown);
    const run = (): unknown => {
        switch (op) {
            case 'get': return name === undefined ? of[a[1] as string] : of[name];
            case 'set': if (name === undefined) of[a[1] as string] = a[2]; else of[name] = a[1]; return undefined;
            case 'call': return (of[name!] as (...x: unknown[]) => unknown).call(of, ...a.slice(1));
            case 'apply': return (of as (...x: unknown[]) => unknown)(...a.slice(1));
            case 'module': return namespace[name!];
            case 'global': return (globalThis as unknown as Record<string, unknown>)[name!];
            case 'typeof': return typeof of;
            default: return Array.isArray(of);
        }
    };
    const v = run();
    if (ret.k === 'void') return undefined;
    if (!isOfType(v, ret)) throw new TypeError(`${name ?? op} is a ${v === null ? 'null' : typeof v}, not a ${typeName(ret)}`);
    return v;
}

function isOfType(v: unknown, t: EirType): boolean {
    if (v === undefined) return ((t.nil ?? 0) & 1) !== 0;
    if (v === null) return ((t.nil ?? 0) & 2) !== 0;
    if (t.k === 'mix') return t.of.some((x) => isOfType(v, withNil(x, 0)));
    return isHostType(t) ? typeof v === 'object' || typeof v === 'function' || typeof v === 'symbol' : typeof v === (t.k === 'f64' ? 'number' : t.k === 'bool' ? 'boolean' : 'string');
}

const ERRORS = ['TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError', 'Error'];

/** What a `catch` is given for `e`, thrown by JS: a number, a string or a boolean as it is, anything else as an Error that keeps it. */
export function hostThrown(e: unknown): unknown {
    if ((typeof e !== 'object' && typeof e !== 'function') || e === null) return e;
    const { name, message } = e as { name?: unknown; message?: unknown };
    const cls = ERRORS.find((c) => e instanceof (globalThis as unknown as Record<string, ErrorConstructor>)[c]!) ?? '';
    return { [ERROR_CLASS]: cls, name: String(name), message: String(message), [KIND]: 0, [HOST_ERROR]: e };
}

/**
 * Why `name`, which asks something of JS, is better left to it, or null. Measured: a number asked for costs some 5 ns,
 * an object 30, a string 140, and being called with an object 90, where JS reads its own in less than one. So one that
 * asks in a loop is slower than JS, and one with no loop of its own has nothing to win it back with.
 */
export function betterInJs(fns: ReadonlyMap<string, EirFn>, hosted: ReadonlySet<string>, name: string): string | null {
    const asks = (n: string): boolean => fns.get(n)?.host !== undefined || hosted.has(n);
    const seen = new Map<string, { loops: boolean; inLoop: boolean }>();
    const look = (n: string): { loops: boolean; inLoop: boolean } => {
        const known = seen.get(n);
        if (known) return known;
        const out = { loops: false, inLoop: false };
        // Round a cycle of functions: one that calls itself is a loop.
        seen.set(n, { loops: true, inLoop: asks(n) });
        const visit = (x: unknown, looped: boolean): void => {
            if (typeof x !== 'object' || x === null) return;
            const at = x as { s?: string; e?: string; target?: { k: string; name?: string } };
            const loop = at.s === 'while';
            if (loop) out.loops = true;
            if (at.e === 'call' && at.target?.k === 'fn') {
                const to = at.target.name!;
                const does = look(to);
                out.loops ||= does.loops;
                out.inLoop ||= does.inLoop || (looped && callsOut(to));
            }
            for (const v of Array.isArray(x) ? x : Object.values(x)) visit(v, looped || loop);
        };
        visit(fns.get(n)?.body ?? [], false);
        seen.set(n, out);
        return out;
    };
    const calling = new Map<string, boolean>();
    /** Whether `n` asks something of JS, itself or by what it calls: a helper's name is not among `hosted`. */
    const callsOut = (n: string): boolean => {
        const known = calling.get(n);
        if (known !== undefined) return known;
        calling.set(n, asks(n));
        const out = asks(n) || [...JSON.stringify(fns.get(n)?.body ?? []).matchAll(/"target":\{"k":"fn","name":"((?:[^"\\]|\\.)*)"/g)].some((m) => callsOut(JSON.parse(`"${m[1]!}"`) as string));
        calling.set(n, out);
        return out;
    };
    const { loops, inLoop } = look(name);
    return inLoop ? 'it asks something of JS in a loop, which JS does faster itself' : loops ? null : 'it asks something of JS and does little else, which JS does faster itself';
}
