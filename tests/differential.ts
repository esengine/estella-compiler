// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    differential.ts — run a module's functions three ways (as
 *          JavaScript, through the interpreter, as C built by the host
 *          compiler) on the same inputs, and report every answer that differs.
 *          Test scaffolding: module.test.ts and fuzz.test.ts share it.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    CFLAGS, compilerFlags, callFn, emitModuleC, findHostCC, openmpFlags,
    type EirFn, type EirType, type FnArg, type FnObject, type ModuleLowering,
} from '../src/index';

export type Answer = number | boolean | string | number[] | FnObject[] | FnObject | undefined;
export type Native = Record<string, (...xs: FnArg[]) => Answer>;

/** A call's arguments copied as one: an object two of them hold, or an array holds twice, is still one. */
export function copyArgs(args: readonly FnArg[]): FnArg[] {
    return structuredClone([...args]);
}

/** What a call answers, or 'throw' for JS's TypeError (a field of undefined); any other error is a bug, and thrown. */
export function answerOf(run: () => Answer): Answer | 'throw' {
    try {
        return run();
    } catch (e) {
        if (e instanceof TypeError) return 'throw';
        throw e;
    }
}

export const isArray = (a: FnArg): a is Exclude<FnArg, number | boolean | FnObject> => ArrayBuffer.isView(a);

export interface DifferentialResult {
    /** Set when the C did not build cleanly: the compiler's output. */
    readonly build: string | null;
    /** `f(args) = js, interpreter gave x`, for every call the interpreter answered differently. */
    readonly interpreted: readonly string[];
    /** `f(args) = js, C gave x`, for every call the C answered differently. */
    readonly compiled: readonly string[];
    /** Set when the C did not finish or failed. */
    readonly run: string | null;
    readonly calls: number;
}

/** What the harness's C needs of the runtime. */
export interface Refs { strings: boolean; lists: boolean; objects: boolean; objectLists: boolean }

/** How a module's calls are drawn and shown: inputs from a seed, answers as text. */
export interface Codec {
    tuples(types: readonly EirType[]): Generator<FnArg[]>;
    decode(result: Answer | 'throw', args: readonly FnArg[], f?: EirFn): string;
    encode(args: readonly FnArg[], f?: EirFn): string;
}

export function codec(
    lowered: ModuleLowering,
    { calls = 400, seed = 0x2545f491 }: { calls?: number; seed?: number } = {},
): Codec & { harness(fns: readonly EirFn[], refs: Refs): string } {
    type TypedArray = Exclude<FnArg, number | boolean | FnObject>;

    /** Each number or boolean an object holds, by path, in its shape's order. */
    function leaves(t: EirType, path: string[] = []): { path: string[]; type: EirType }[] {
        if (t.k !== 'struct') return [{ path, type: t }];
        return lowered.structs.get(t.name)!.fields.flatMap(([n, ft]) => leaves(ft, [...path, n]));
    }

    function leafOf(o: FnObject, path: readonly string[]): number | boolean {
        return path.reduce<unknown>((cur, k) => (cur as FnObject)[k], o) as number | boolean;
    }

    const CTORS: Record<string, new (values: number[]) => TypedArray> = {
        f64: Float64Array, f32: Float32Array, i32: Int32Array, u32: Uint32Array, i16: Int16Array,
        u16: Uint16Array, i8: Int8Array, u8: Uint8Array, u8c: Uint8ClampedArray,
    };
    const C_ELEM: Record<string, string> = {
        f64: 'double', f32: 'float', i32: 'int32_t', u32: 'uint32_t', i16: 'int16_t',
        u16: 'uint16_t', i8: 'int8_t', u8: 'uint8_t', u8c: 'uint8_t',
    };

    /** The values JS and C most often disagree on, and some ordinary ones. */
    const EDGES = [
        0, -0, 1, -1, 0.5, -0.5, 1.5, -1.5, 2.5, -2.5, 0.49999999999999994, -0.49999999999999994,
        3, 7.25, -7.25, 1e308, -1e308, 5e-324, -5e-324, 2 ** 53, 1 / 3,
        31, 32, 33, -1 >>> 0, 2 ** 31, -(2 ** 31), 2 ** 32 + 5, -(2 ** 32) - 7, 2 ** 52 + 0.5, 3.4028235677973366e38,
        Infinity, -Infinity, NaN,
    ];

    /** A fixed stream, so a failure reproduces. */
    function* tuples(types: readonly EirType[]): Generator<FnArg[]> {
        let s = seed;
        const next = (): number => {
            s = (s + 0x6d2b79f5) | 0;
            let t = Math.imul(s ^ (s >>> 15), s | 1);
            t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
        for (let n = 0; n < calls; n++) {
            const number = (): number => (next() < 0.6
                ? EDGES[Math.floor(next() * EDGES.length)]!
                : (next() - 0.5) * 10 ** Math.floor(next() * 12 - 4));
            const object = (t: EirType): FnObject => Object.fromEntries(lowered.structs.get((t as { name: string }).name)!
                .fields.map(([n, ft]) => [n, ft.k === 'struct' ? object(ft) : ft.k === 'bool' ? next() < 0.5 : number()]));
            // Objects held by reference: now and then one the call holds already, by another argument or element.
            const pool = new Map<string, FnObject[]>();
            const held = (t: EirType & { k: 'obj' }): FnObject => {
                const mine = pool.get(t.name) ?? [];
                pool.set(t.name, mine);
                if (mine.length > 0 && next() < 0.25) return mine[Math.floor(next() * mine.length)]!;
                const o = object(t);
                mine.push(o);
                return o;
            };
            // Pieces UTF-16 is hard on: nothing, non-ASCII, a pair, lone halves, digits.
            const PIECES = ['', 'a', 'abc', 'Hello', ' ', 'ab ab', '0', '42', '-1.5', '1e21', 'é', '世界', '😀', '\uD800', '\uDC00', 'x\uD83D', 'AAAAA', 'b'];
            const text = (): string => Array.from({ length: Math.floor(next() * 4) }, () => PIECES[Math.floor(next() * PIECES.length)]!).join('');
            yield types.map((t): FnArg => {
                if (t.k === 'bool') return next() < 0.5;
                if (t.k === 'string') return text();
                if (t.k === 'obj') return (next() < 0.1 ? undefined : held(t)) as unknown as FnArg;
                if (t.k === 'list' && t.elem.k === 'obj') {
                    // Up to 8 objects, now and then a hole or an element that is undefined among them.
                    const elem = t.elem;
                    const xs: (FnObject | undefined)[] = [];
                    const n = Math.floor(next() * 9);
                    for (let i = 0; i < n; i++) {
                        const r = next();
                        if (r < 0.12) xs.length = i + 1;
                        else xs[i] = r < 0.17 ? undefined : held(elem);
                    }
                    return xs as FnObject[];
                }
                if (t.k === 'list') {
                    // Up to 8 numbers, now and then a hole among them.
                    const xs = Array.from({ length: Math.floor(next() * 9) }, number);
                    for (let i = 0; i < xs.length; i++) if (next() < 0.12) delete xs[i];
                    return xs;
                }
                if (t.k === 'struct') return object(t);
                if (t.k === 'array') return new CTORS[t.elem]!(Array.from({ length: Math.floor(next() * 9) }, number));
                return number();
            });
        }
    }

    /** A value as the harness writes it: 16 hex digits of the double, or 0/1. */
    function bits(v: number | boolean): string {
        if (typeof v === 'boolean') return v ? '1' : '0';
        // NaN has many encodings and ECMAScript does not say which one an operation
        // makes; every other value has one.
        if (Number.isNaN(v)) return 'nan';
        const b = Buffer.alloc(8);
        b.writeDoubleBE(v);
        return b.toString('hex');
    }

    /** Whether `t` holds objects by reference: a call taking one carries its objects in a table. */
    const holdsObjects = (t: EirType): boolean => t.k === 'obj' || (t.k === 'list' && t.elem.k === 'obj');

    /**
     * A call as the harness reads it: the values, an array as its length then its elements. Objects held
     * by reference are numbers into a table given last, each object once, so one held twice is one.
     */
    function encode(args: readonly FnArg[], f?: EirFn): string {
        if (!f || !f.params.some((p) => holdsObjects(p.type))) return encodePlain(args);
        const table = new Map<FnObject, number>();
        const shapes: string[] = [];
        const ref = (o: unknown, t: EirType): string => {
            if (o === undefined) return 'u';
            let k = table.get(o as FnObject);
            if (k === undefined) {
                k = table.size;
                table.set(o as FnObject, k);
                shapes.push((t as { name: string }).name);
            }
            return String(k);
        };
        const toks = args.map((a, i) => {
            const t = f.params[i]!.type;
            if (t.k === 'obj') return `p,${ref(a, t)}`;
            if (t.k === 'list' && t.elem.k === 'obj') {
                const xs = a as unknown as unknown[];
                return ['L', xs.length, ...Array.from({ length: xs.length }, (_, j) => (j in xs ? ref(xs[j], t.elem) : 'h'))].join(',');
            }
            return encodePlain([a]);
        });
        const objects = [...table.keys()].flatMap((o, k) => {
            const def = lowered.structs.get(shapes[k]!)!;
            return [def.fields.length, ...def.fields.map(([n, ft]) => (ft.k === 'bool' ? (o[n] ? 'Y' : 'N') : hexOf(o[n] as number)))];
        });
        return [...toks, ['T', table.size, ...objects].join(',')].join(' ');
    }

    function encodePlain(args: readonly FnArg[]): string {
        return args.map((a) => (typeof a === 'boolean' ? (a ? '1' : '0')
            : typeof a === 'string' ? ['t', a.length, ...Array.from({ length: a.length }, (_, i) => a.charCodeAt(i).toString(16))].join(',')
            : Array.isArray(a) ? ['l', a.length, ...Array.from({ length: a.length }, (_, i) => (i in a ? hexOf(a[i] as number) : 'h'))].join(',')
            : typeof a === 'number' ? hexOf(a)
                : isArray(a) ? [a.length, ...Array.from(a as ArrayLike<number>, hexOf)].join(',')
                    : ['o', ...flat(a).map((v) => hexOf(Number(v)))].join(','))).join(' ');
    }

    /** An object's numbers and booleans, in its shape's order: what the harness reads and prints. */
    function flat(o: FnObject): (number | boolean)[] {
        const shape = Object.keys(o).sort().join();
        const t = [...lowered.structs.values()].find((d) => d.fields.map(([n]) => n).sort().join() === shape)!;
        return leaves({ k: 'struct', name: t.name }).map((l) => leafOf(o, l.path));
    }

    function shown(v: number | boolean | string | number[] | FnObject | undefined): string {
        if (v === undefined) return 'void';
        // An array: its elements (h for a hole), then its keys that are not indices, first written first.
        if (Array.isArray(v)) {
            const elems = Array.from({ length: v.length }, (_, i) => (i in v ? bits(v[i]!) : 'h'));
            const props = Object.keys(v).filter((k) => !(String(Number(k) >>> 0) === k && Number(k) < 4294967295))
                .map((k) => `${bits(Number(k))}:${bits((v as unknown as Record<string, number>)[k]!)}`);
            return `[${elems.join(',')}${props.length > 0 ? `|${props.join(',')}` : ''}]`;
        }
        // A string by its code units: a lone surrogate is one, as it is in JS.
        if (typeof v === 'string') return `s:${Array.from({ length: v.length }, (_, i) => v.charCodeAt(i).toString(16).padStart(4, '0')).join('')}`;
        return typeof v === 'object' ? `{${flat(v).map((x) => bits(Number(x))).join(',')}}` : bits(v);
    }

    /** What a call answered, and every array and object it was given, after it. */
    function decode(result: Answer | 'throw', args: readonly FnArg[], f?: EirFn): string {
        if (!f) {
            return [result === 'throw' ? 'throw' : shown(result as never), ...args.filter((a) => typeof a === 'object')
                .map((a) => (isArray(a) ? `[${Array.from(a as ArrayLike<number>, bits).join(',')}]` : shown(a as FnObject | number[])))].join(' ');
        }
        // Each object held by reference numbered where first seen: the answer first, then each argument in turn.
        const seen = new Map<FnObject, number>();
        const typed = (v: unknown, t: EirType): string => {
            if (t.k === 'obj') {
                if (v === undefined) return 'u';
                const o = v as FnObject;
                const k = seen.get(o);
                if (k !== undefined) return `#${k}`;
                seen.set(o, seen.size);
                return `#${seen.size - 1}{${lowered.structs.get(t.name)!.fields.map(([n]) => bits(Number(o[n]))).join(',')}}`;
            }
            if (t.k === 'list' && t.elem.k === 'obj') {
                const xs = v as unknown as Record<string, unknown> & unknown[];
                const elems = Array.from({ length: xs.length }, (_, i) => (i in xs ? typed(xs[i], t.elem) : 'h'));
                const props = Object.keys(xs).filter((k) => !(String(Number(k) >>> 0) === k && Number(k) < 4294967295))
                    .map((k) => `${bits(Number(k))}:${typed(xs[k], t.elem)}`);
                return `[${elems.join(',')}${props.length > 0 ? `|${props.join(',')}` : ''}]`;
            }
            if (t.k === 'array') return `[${Array.from(v as ArrayLike<number>, bits).join(',')}]`;
            if (t.k === 'void') return 'void';
            return shown(v as never);
        };
        const head = result === 'throw' ? 'throw' : typed(result, f.ret);
        const after = f.params.flatMap((p, i) => (['list', 'struct', 'array', 'obj'].includes(p.type.k) ? [typed(args[i], p.type)] : []));
        return [head, ...after].join(' ');
    }

    function hexOf(v: number): string {
        return Number.isNaN(v) ? '7ff8000000000000' : bits(v);
    }

    function harness(fns: readonly EirFn[], refs: Refs): string {
        const strings = refs.strings;
        const objects = refs.objects || refs.objectLists;
        const boxed = [...lowered.structs.values()].filter((d) => d.boxed);
        const cases = fns.map((f, k) => {
            const setup: string[] = [];
            const after: string[] = [];
            const table = f.params.some((p) => holdsObjects(p.type));
            if (table) setup.push(`mktable(tok[${f.params.length + 1}]);`);
            const args = f.params.map((p, i) => {
                const tok = `tok[${i + 1}]`;
                if (p.type.k === 'bool') return `atoi(${tok})`;
                if (p.type.k === 'obj') {
                    after.push(`printf(" "); show_${p.type.name}(o${i});`);
                    setup.push(`es_s_${p.type.name} *o${i} = (es_s_${p.type.name} *)objarg(${tok});`);
                    return `o${i}`;
                }
                if (p.type.k === 'list' && p.type.elem.k === 'obj') {
                    setup.push(`es_olist *l${i} = mkolist(${tok});`);
                    after.push(`printf(" "); showl_${(p.type.elem as { name: string }).name}(l${i}); es_olist_drop(l${i});`);
                    return `l${i}`;
                }
                if (p.type.k === 'string') {
                    setup.push(`es_str *t${i} = mkstr(${tok});`);
                    after.push(`es_str_drop(t${i});`);
                    return `t${i}`;
                }
                if (p.type.k === 'list') {
                    setup.push(`es_list *l${i} = mklist(${tok});`);
                    after.push(`printf(" "); showlist(l${i}); es_list_drop(l${i});`);
                    return `l${i}`;
                }
                if (p.type.k === 'struct') {
                    const T = `es_s_${p.type.name}`;
                    const ls = leaves(p.type);
                    setup.push(`${T} s${i}; uint32_t n${i} = 0; free(vec(${tok} + 1, 1, &n${i}));`,
                        ...ls.map((l, j) => `s${i}.${l.path.join('.')} = ${l.type.k === 'bool' ? `vals[${j}] != 0.0` : `vals[${j}]`};`));
                    after.push(`printf(" {"); ${ls.map((l, j) => `${j ? 'printf(","); ' : ''}${l.type.k === 'bool' ? `hex(s${i}.${l.path.join('.')} ? 1.0 : 0.0)` : `hex(s${i}.${l.path.join('.')})`};`).join(' ')} printf("}");`);
                    return `&s${i}`;
                }
                if (p.type.k !== 'array') return `d(${tok})`;
                const T = C_ELEM[p.type.elem]!;
                setup.push(`uint32_t n${i} = 0; ${T} *a${i} = (${T} *)vec(${tok}, sizeof(${T}), &n${i});`,
                    `{ uint32_t j; for (j = 0; j < n${i}; j++) a${i}[j] = (${T})vals[j]; }`);
                after.push(`printf(" ["); { uint32_t j; for (j = 0; j < n${i}; j++) { if (j) printf(","); hex((double)a${i}[j]); } } printf("]"); free(a${i});`);
                return `a${i}, n${i}`;
            });
            const call = `${f.name}(${args.join(', ')})`;
            // The answer held, then shown unless the call threw: then it is no value.
            const ret = f.ret;
            const [held, show] = ((): [string, string] => {
                switch (ret.k) {
                    case 'bool': return [`int r = ${call};`, 'printf("%d", r ? 1 : 0);'];
                    case 'void': return [`${call};`, 'printf("void");'];
                    case 'list':
                        return ret.elem.k === 'obj'
                            ? [`es_olist *r = ${call};`, `showl_${ret.elem.name}(r); es_olist_drop(r);`]
                            : [`es_list *r = ${call};`, 'showlist(r); es_list_drop(r);'];
                    case 'obj': return [`es_s_${ret.name} *r = ${call};`, `show_${ret.name}(r); es_obj_drop(r);`];
                    case 'string':
                        return [`es_str *r = ${call};`, 'uint32_t j; printf("s:"); for (j = 0; j < es_str_length(r); j++) printf("%04x", (unsigned)es_str_data(r)[j]); es_str_drop(r);'];
                    case 'struct': {
                        const ls = leaves(ret);
                        return [`es_s_${ret.name} r = ${call};`, `printf("{"); ${ls.map((l, j) => `${j ? 'printf(","); ' : ''}${l.type.k === 'bool' ? `hex(r.${l.path.join('.')} ? 1.0 : 0.0)` : `hex(r.${l.path.join('.')})`};`).join(' ')} printf("}");`];
                    }
                    default: return [`double r = ${call};`, 'hex(r);'];
                }
            })();
            const print = objects ? `{ ${held} if (es_take_thrown()) printf("throw"); else { ${show} } }` : `{ ${held} ${show} }`;
            const drop = table ? ' { int j; for (j = 0; j < nob; j++) es_obj_drop(ob[j]); }' : '';
            return `        case ${k}: { ${objects ? 'nseen = 0; ' : ''}${setup.join(' ')} ${print} ${after.join(' ')}${drop} printf("\\n"); break; }`;
        });
        return `/* Test scaffolding, not compiler output. */
    #include <stdio.h>
    #include <stdlib.h>
    #include <string.h>
    #include "module.h"

    static inline double d(const char *s) { unsigned long long u = strtoull(s, NULL, 16); double v; memcpy(&v, &u, 8); return v; }
    static inline void hex(double v) {
        unsigned long long u;
        if (v != v) { printf("nan"); return; }
        memcpy(&u, &v, 8);
        printf("%08x%08x", (unsigned)(u >> 32), (unsigned)(u & 0xffffffffu));
    }
    static double vals[64];
    ${strings ? `/* "t,n,u0,u1,..." as a string the call borrows. */
    static inline es_str *mkstr(char *s) {
        uint32_t n = (uint32_t)strtoul(s + 2, NULL, 10), k = 0;
        es_str *r = es_str_make(n);
        char *p = strchr(s + 2, ',');
        while (p && k < n) { es_str_data(r)[k++] = (uint16_t)strtoul(p + 1, NULL, 16); p = strchr(p + 1, ','); }
        return r;
    }
` : ''}
    ${refs.lists ? `/* "l,n,e0,h,..." as an array the call borrows: h a hole. */
    static inline es_list *mklist(char *s) {
        uint32_t n = (uint32_t)strtoul(s + 2, NULL, 10), k = 0;
        es_list *r = es_list_alloc(n);
        char *p = strchr(s + 2, ',');
        while (p && k < n) { es_list_data(r)[k++] = p[1] == 'h' ? es_hole() : d(p + 1); p = strchr(p + 1, ','); }
        return r;
    }
    static inline void showlist(es_list *l) {
        uint32_t j;
        printf("[");
        for (j = 0; j < es_list_size(l); j++) { if (j) printf(","); if (es_is_hole(es_list_data(l)[j])) printf("h"); else hex(es_list_data(l)[j]); }
        for (j = 0; j < es_list_props(l); j++) { printf(j ? "," : "|"); hex(es_list_prop_key(l, j)); printf(":"); hex(es_list_prop_value(l, j)); }
        printf("]");
    }` : ''}
    ${objects ? `/* The objects a call holds, from "T,count,k,v0,...": k fields each, Y/N a boolean. */
    static void *ob[256];
    static int nob;
    static void *seen[1024];
    static int nseen;
    static void mktable(char *s) {
        char *p = strchr(s, ',');
        int count = atoi(p + 1), i, j;
        nob = 0;
        p = strchr(p + 1, ',');
        for (i = 0; i < count && p; i++) {
            int k = atoi(p + 1);
            unsigned char *o = (unsigned char *)es_obj_new((uint32_t)k);
            p = strchr(p + 1, ',');
            for (j = 0; j < k && p; j++) {
                if (p[1] == 'Y' || p[1] == 'N') { int64_t b = p[1] == 'Y'; memcpy(o + 8 + 8 * j, &b, 8); }
                else { double v = d(p + 1); memcpy(o + 8 + 8 * j, &v, 8); }
                p = strchr(p + 1, ',');
            }
            ob[nob++] = o;
        }
    }
    /* "p,k" the table's object k, "p,u" undefined. */
    static __attribute__((unused)) void *objarg(char *s) { return s[2] == 'u' ? es_undefined() : ob[atoi(s + 2)]; }
    static __attribute__((unused)) int seen_at(void *o) { int k; for (k = 0; k < nseen; k++) if (seen[k] == o) return k; seen[nseen] = o; return -1 - nseen++; }
${refs.objectLists ? `    /* "L,n,e0,h,u,..." as an array of the table's objects: h a hole, u undefined. */
    static es_olist *mkolist(char *s) {
        uint32_t n = (uint32_t)strtoul(s + 2, NULL, 10), k = 0;
        es_olist *r = es_olist_alloc(n);
        char *p = strchr(s + 2, ',');
        while (p && k < n) {
            if (p[1] == 'u') es_olist_put(r, k, (es_obj *)es_undefined());
            else if (p[1] != 'h') es_olist_put(r, k, (es_obj *)ob[atoi(p + 1)]);
            k++;
            p = strchr(p + 1, ',');
        }
        return r;
    }
` : ''}${boxed.map((def) => `    static void show_${def.name}(es_s_${def.name} *o) {
        int k;
        if ((void *)o == es_undefined()) { printf("u"); return; }
        if (((es_obj *)o)->rc == 0xDEADDEADDEADDEADull) { printf("dead"); return; }
        k = seen_at(o);
        if (k >= 0) { printf("#%d", k); return; }
        printf("#%d{", -1 - k);
        ${def.fields.map(([n], j) => `${j ? 'printf(","); ' : ''}hex((double)o->${n});`).join(' ')}
        printf("}");
    }
${refs.objectLists ? `    static void showl_${def.name}(es_olist *l) {
        uint32_t j;
        printf("[");
        for (j = 0; j < es_olist_size(l); j++) { if (j) printf(","); if (!es_olist_data(l)[j]) printf("h"); else show_${def.name}((es_s_${def.name} *)es_olist_data(l)[j]); }
        for (j = 0; j < es_olist_props(l); j++) { printf(j ? "," : "|"); hex(es_olist_prop_key(l, j)); printf(":"); show_${def.name}((es_s_${def.name} *)es_olist_prop_value(l, j)); }
        printf("]");
    }
` : ''}`).join('')}` : ''}
    ${strings || refs.lists || objects ? 'extern long es_ref_live;' : ''}
    /* "n,e0,e1,..." into vals, and a buffer for n elements of the given size. */
    static inline void *vec(char *s, size_t size, uint32_t *n) {
        uint32_t k = 0;
        char *p = strchr(s, ',');
        *n = (uint32_t)strtoul(s, NULL, 10);
        while (p && k < 64u) { vals[k++] = d(p + 1); p = strchr(p + 1, ','); }
        return calloc(*n > 0 ? *n : 1, size);
    }

    int main(void) {
        static char line[1 << 16];
        while (fgets(line, sizeof line, stdin)) {
            char *tok[32];
            int n = 0;
            char *p = strtok(line, " \\n");
            while (p && n < 32) { tok[n++] = p; p = strtok(NULL, " \\n"); }
            if (n == 0) continue;
            switch (atoi(tok[0])) {
    ${cases.join('\n')}
            default: return 7;
            }
        }
        ${strings || refs.lists || objects ? 'printf("live %ld\\n", es_ref_live);' : ''}
        return 0;
    }
    `;
    }

    return { tuples, decode, encode, harness };
}

/**
 * `names`' functions from `lowered`, each called `calls` times with inputs drawn
 * from `seed`, against `native` — the same functions as JavaScript.
 */
export function differential(
    lowered: ModuleLowering,
    native: Native,
    names: readonly string[],
    options: { calls?: number; seed?: number; inputs?: readonly (readonly FnArg[])[] } = {},
): DifferentialResult {
    const { decode, encode, harness, tuples: drawn } = codec(lowered, options);
    // Given inputs, every function takes those; else each draws its own.
    const tuples = (types: readonly EirType[]): Iterable<FnArg[]> => (options.inputs ? options.inputs.map((a) => [...a]) : drawn(types));
    const fns = names.map((n) => lowered.fns.get(n)!);
    const c = emitModuleC(lowered.fns, names, lowered.structs);
    const dir = mkdtempSync(join(tmpdir(), 'estella-differential-'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'estella_lang.h'), c.header);
    writeFileSync(join(dir, 'module.h'), c.decls);
    writeFileSync(join(dir, 'module.c'), c.source);
    const refs: Refs = {
        strings: c.decls.includes('es_str_make'), lists: c.decls.includes('es_list_alloc'),
        objects: c.decls.includes('es_obj_new'), objectLists: c.decls.includes('es_olist_alloc'),
    };
    const counted = refs.strings || refs.lists || refs.objects;
    writeFileSync(join(dir, 'main.c'), harness(fns, refs));
    const exe = join(dir, `module${process.platform === 'win32' ? '.exe' : ''}`);
    // Parallel loops on, from their first pass: the differential sees them run on threads.
    const parallel = openmpFlags(findHostCC()!).length > 0
        ? [...openmpFlags(findHostCC()!), '-DES_PARALLEL_MIN=0', '-DES_PARALLEL_MIN_NESTED=0'] : [];
    const built = spawnSync(findHostCC()!, [...CFLAGS, ...compilerFlags(findHostCC()!), ...parallel, ...(counted ? ['-DES_REF_COUNT'] : []), '-Wall', '-Wextra', '-o', exe,
        join(dir, 'main.c'), join(dir, 'module.c'), '-lm'], { encoding: 'utf8' });
    // A warning in generated code is one nobody will read: the bar is none.
    const build = built.status !== 0 || built.stderr.trim() !== '' ? `${built.stderr}`.trim() || 'failed' : null;

    const lines: string[] = [];
    const expected: string[] = [];
    const interpreted: string[] = [];
    fns.forEach((f, k) => {
        for (const args of tuples(f.params.map((p) => p.type))) {
            const call = `${f.name}(${encode(args, f)})`;
            const js = copyArgs(args);
            // The layer's one stated difference: returning a read from outside an
            // array returns NaN, where JS returns undefined.
            const answer = answerOf(() => native[f.name]!(...js));
            const want = decode(answer === undefined && f.ret.k === 'f64' ? NaN : answer, js, f);
            const ir = copyArgs(args);
            const got = decode(answerOf(() => callFn(lowered.fns, f.name, ir)), ir, f);
            if (got !== want) interpreted.push(`${call} = ${want}, interpreter gave ${got}`);
            lines.push(`${k} ${encode(args, f)}`);
            expected.push(`${call} = ${want}`);
        }
    });
    if (build) return { build, interpreted, compiled: [], run: null, calls: expected.length };
    const run = spawnSync(exe, [], { input: `${lines.join('\n')}\n`, encoding: 'utf8', maxBuffer: 1 << 26, timeout: 60_000 });
    if (run.status !== 0) {
        return { build, interpreted, compiled: [], run: run.error ? `the C did not finish: ${run.error.message}` : `status ${run.status}: ${run.stderr}`, calls: expected.length };
    }
    const got = run.stdout.trim().split(/\r?\n/);
    // Every string and array the calls made, and every one they were handed, let go by the end.
    if (counted) {
        const live = got.pop();
        if (live !== 'live 0') return { build, interpreted, compiled: [`strings, arrays or objects still alive after every call: ${live}`], run: null, calls: expected.length };
    }
    const compiled = expected.flatMap((e, i) => (e.endsWith(` = ${got[i]}`) ? [] : [`${e}, C gave ${got[i]}`]));
    return { build, interpreted, compiled, run: null, calls: expected.length };
}
