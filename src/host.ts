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
import { askedMath, ERROR_CLASS, heldBy, KIND, typeName, withNil, type EirFn, type EirType, type Expr, type Local, type Stmt, type StructDef } from './eir';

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

/** The passes a function's loops make, all told, under which it is not worth calling into another module for. */
const FEW = 1000;
/** What a Math function asked of JS costs over what JS's own call does, in expressions worked out here instead: one an engine knows as its own, and any other. */
const ASKED = 15;
const ASKED_BY_CALL = 60;
const KNOWN_MATH: ReadonlySet<string> = new Set(['acos', 'asin', 'atan', 'atan2', 'cos', 'exp', 'log', 'pow', 'sin', 'tan']);
/** The passes a loop is taken to make at most, to weigh what is in it against what is beside it. */
const WEIGHED = 16;
/** The passes a loop makes under which one inside another is part of that one's. */
const A_FEW = 8;

/**
 * Why the exported `name` is better left to JS, or null: it does too little to win back the call (some 10 ns), or asks
 * things of JS in a loop (5 ns a number, 30 an object, 140 a string, where JS reads its own in under one), or goes only
 * once over what is copied for it (some 150 ns an object, 5 a number, where a pass wins one or two), or does little but
 * ask for Math.
 */
export function betterInJs(fns: ReadonlyMap<string, EirFn>, hosted: ReadonlySet<string>, name: string, structs: ReadonlyMap<string, StructDef> = new Map()): string | null {
    /** `deep`: how many loops are inside one another, of more than A_FEW passes each. `works` the expressions worked out, `asks` what those asked for cost. */
    interface Does { passes: number; asksInLoop: boolean; deep: number; works: number; asks: number }
    const seen = new Map<string, Does>();
    const look = (n: string): Does => {
        const known = seen.get(n);
        if (known) return known;
        const out: Does = { passes: 0, asksInLoop: false, deep: 0, works: 0, asks: 0 };
        // Round a cycle of functions: one that calls itself is a loop.
        seen.set(n, { passes: Infinity, asksInLoop: hosted.has(n), deep: Infinity, works: 0, asks: 0 });
        const consts = constantsOf(fns.get(n));
        const visit = (x: unknown, times: number, looped: boolean, depth: number, weight: number): void => {
            if (typeof x !== 'object' || x === null) return;
            const at = x as Stmt | Expr;
            if ('s' in at && at.s === 'while') {
                const passes = passesOf(at.cond, consts);
                const each = times * passes;
                const inside = depth + (passes > A_FEW ? 1 : 0);
                out.passes += each;
                out.deep = Math.max(out.deep, inside);
                const heavy = weight * Math.min(passes, WEIGHED);
                visit(at.cond, each, true, inside, heavy);
                visit(at.body, each, true, inside, heavy);
                return;
            }
            if ('e' in at && at.e !== 'const' && at.e !== 'read') out.works += weight;
            const asked = 'e' in at && at.e === 'call' && at.target.k === 'math' ? askedMath(at.target.fn) : null;
            if (asked) out.asks += weight * (KNOWN_MATH.has(asked) ? ASKED : ASKED_BY_CALL);
            if ('e' in at && at.e === 'call' && at.target.k === 'fn') {
                const to = at.target.name;
                const does = look(to);
                out.passes += times * does.passes;
                out.deep = Math.max(out.deep, depth + does.deep);
                out.works += weight * does.works;
                out.asks += weight * does.asks;
                out.asksInLoop ||= does.asksInLoop || (looped && callsOut(to));
            }
            // One the runtime does for as long as its string or array is.
            if ('e' in at && ((at.e === 'strop' && !['length', 'charCodeAt', 'charAt', 'at', 'eq', 'ne'].includes(at.op)) || (at.e === 'cop' && at.op === 'copy'))) out.passes += times * 10;
            for (const v of Array.isArray(x) ? x : Object.values(x)) visit(v, times, looped, depth, weight);
        };
        visit(fns.get(n)?.body ?? [], 1, false, 0, 1);
        seen.set(n, out);
        return out;
    };
    const calling = new Map<string, boolean>();
    /** Whether `n` asks something of JS, itself or by what it calls: a helper's name is not among `hosted`. */
    const callsOut = (n: string): boolean => {
        const known = calling.get(n);
        if (known !== undefined) return known;
        const asks = fns.get(n)?.host !== undefined || hosted.has(n);
        calling.set(n, asks);
        const out = asks || [...JSON.stringify(fns.get(n)?.body ?? []).matchAll(/"target":\{"k":"fn","name":"((?:[^"\\]|\\.)*)"/g)].some((m) => callsOut(JSON.parse(`"${m[1]!}"`) as string));
        calling.set(n, out);
        return out;
    };
    const { passes, asksInLoop, deep, works, asks } = look(name);
    if (asksInLoop) return 'it asks something of JS in a loop, which JS does faster itself';
    if (passes < FEW) return 'it does too little for what calling it costs';
    if (asks > works) return 'it does little but ask for Math, which JS does as fast itself';
    const f = fns.get(name)!;
    return deep < 2 && [...f.params.map((p) => p.type), f.ret].some((t) => copiedByElement(t, structs)) ? 'it goes once over what is copied for it an element at a time, which costs more' : null;
}

/** Whether a value of type `t` holds as many others as it likes, each copied on its own between JS and WebAssembly. */
function copiedByElement(t: EirType, structs: ReadonlyMap<string, StructDef>, seen = new Set<string>()): boolean {
    if (t.k === 'list' || t.k === 'set' || t.k === 'map') return true;
    if (t.k === 'obj') { if (seen.has(t.name)) return true; seen.add(t.name); }
    return heldBy(t, structs).some((x) => copiedByElement(x, structs, seen));
}

/** How many passes a loop with this test makes, taken from 0, where the test says: else as many as it may. */
function passesOf(cond: Expr, consts: ReadonlyMap<number, number>): number {
    if (cond.e === 'logic' && cond.op === '&&') return Math.min(passesOf(cond.l, consts), passesOf(cond.r, consts));
    const bound = cond.e === 'bin' && (cond.op === '<' || cond.op === '<=') ? cond.r : null;
    const most = bound && known(bound, consts);
    return most === null ? Infinity : Math.max(1, most);
}

/** `e` where it is a number known here, or null. */
function known(e: Expr, consts: ReadonlyMap<number, number>): number | null {
    if (e.e === 'const') return typeof e.value === 'number' ? e.value : null;
    if (e.e === 'read') return e.place.p === 'local' ? consts.get(e.place.id) ?? null : null;
    if (e.e !== 'bin') return null;
    const [l, r] = [known(e.l, consts), known(e.r, consts)];
    return l === null || r === null ? null : e.op === '+' ? l + r : e.op === '-' ? l - r : e.op === '*' ? l * r : null;
}

/** The locals of `f` given one number known here, once. */
function constantsOf(f: EirFn | undefined): Map<number, number> {
    const given = new Map<number, Expr[]>();
    const visit = (x: unknown): void => {
        if (typeof x !== 'object' || x === null) return;
        const s = x as Stmt;
        if (s.s === 'let') given.set(s.id, [...(given.get(s.id) ?? []), s.value]);
        if (s.s === 'assign' && s.target.p === 'local') given.set(s.target.id, [...(given.get(s.target.id) ?? []), s.value]);
        for (const v of Array.isArray(x) ? x : Object.values(x)) visit(v);
    };
    visit(f?.body);
    const out = new Map<number, number>();
    for (const [id, [one, ...more]] of given) { const v = one && more.length === 0 ? known(one, out) : null; if (v !== null) out.set(id, v); }
    return out;
}
