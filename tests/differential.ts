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

export type Native = Record<string, (...xs: FnArg[]) => number | boolean | string | number[] | FnObject | undefined>;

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

/** How a module's calls are drawn and shown: inputs from a seed, answers as text. */
export interface Codec {
    tuples(types: readonly EirType[]): Generator<FnArg[]>;
    decode(result: number | boolean | string | number[] | FnObject | undefined, args: readonly FnArg[]): string;
    encode(args: readonly FnArg[]): string;
}

export function codec(
    lowered: ModuleLowering,
    { calls = 400, seed = 0x2545f491 }: { calls?: number; seed?: number } = {},
): Codec & { harness(fns: readonly EirFn[], refs: { strings: boolean; lists: boolean }): string } {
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
            // Pieces UTF-16 is hard on: nothing, non-ASCII, a pair, lone halves, digits.
            const PIECES = ['', 'a', 'abc', 'Hello', ' ', 'ab ab', '0', '42', '-1.5', '1e21', 'é', '世界', '😀', '\uD800', '\uDC00', 'x\uD83D', 'AAAAA', 'b'];
            const text = (): string => Array.from({ length: Math.floor(next() * 4) }, () => PIECES[Math.floor(next() * PIECES.length)]!).join('');
            yield types.map((t): FnArg => {
                if (t.k === 'bool') return next() < 0.5;
                if (t.k === 'string') return text();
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

    /** A call as the harness reads it: the values, an array as its length then its elements. */
    function encode(args: readonly FnArg[]): string {
        return args.map((a) => (typeof a === 'boolean' ? (a ? '1' : '0')
            : typeof a === 'string' ? ['t', a.length, ...Array.from({ length: a.length }, (_, i) => a.charCodeAt(i).toString(16))].join(',')
            : Array.isArray(a) ? ['l', a.length, ...Array.from({ length: a.length }, (_, i) => (i in a ? hexOf(a[i]!) : 'h'))].join(',')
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
    function decode(result: number | boolean | string | number[] | FnObject | undefined, args: readonly FnArg[]): string {
        return [shown(result), ...args.filter((a) => typeof a === 'object')
            .map((a) => (isArray(a) ? `[${Array.from(a as ArrayLike<number>, bits).join(',')}]` : shown(a as FnObject | number[])))].join(' ');
    }

    function hexOf(v: number): string {
        return Number.isNaN(v) ? '7ff8000000000000' : bits(v);
    }

    function harness(fns: readonly EirFn[], refs: { strings: boolean; lists: boolean }): string {
        const strings = refs.strings;
        const cases = fns.map((f, k) => {
            const setup: string[] = [];
            const after: string[] = [];
            const args = f.params.map((p, i) => {
                const tok = `tok[${i + 1}]`;
                if (p.type.k === 'bool') return `atoi(${tok})`;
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
            let print = f.ret.k === 'bool' ? `printf("%d", ${call} ? 1 : 0);` : f.ret.k === 'void' ? `${call}; printf("void");` : `hex(${call});`;
            if (f.ret.k === 'list') print = `{ es_list *r = ${call}; showlist(r); es_list_drop(r); }`;
            if (f.ret.k === 'string') {
                print = `{ es_str *r = ${call}; uint32_t j; printf("s:"); for (j = 0; j < es_str_length(r); j++) printf("%04x", (unsigned)es_str_data(r)[j]); es_str_drop(r); }`;
            }
            if (f.ret.k === 'struct') {
                const ls = leaves(f.ret);
                print = `{ es_s_${f.ret.name} r = ${call}; printf("{"); ${ls.map((l, j) => `${j ? 'printf(","); ' : ''}${l.type.k === 'bool' ? `hex(r.${l.path.join('.')} ? 1.0 : 0.0)` : `hex(r.${l.path.join('.')})`};`).join(' ')} printf("}"); }`;
            }
            return `        case ${k}: { ${setup.join(' ')} ${print} ${after.join(' ')} printf("\\n"); break; }`;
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
    ${strings || refs.lists ? 'extern long es_ref_live;' : ''}
    /* "n,e0,e1,..." into vals, and a buffer for n elements of the given size. */
    static inline void *vec(char *s, size_t size, uint32_t *n) {
        uint32_t k = 0;
        char *p = strchr(s, ',');
        *n = (uint32_t)strtoul(s, NULL, 10);
        while (p && k < 64u) { vals[k++] = d(p + 1); p = strchr(p + 1, ','); }
        return calloc(*n > 0 ? *n : 1, size);
    }

    int main(void) {
        char line[4096];
        while (fgets(line, sizeof line, stdin)) {
            char *tok[16];
            int n = 0;
            char *p = strtok(line, " \\n");
            while (p && n < 16) { tok[n++] = p; p = strtok(NULL, " \\n"); }
            if (n == 0) continue;
            switch (atoi(tok[0])) {
    ${cases.join('\n')}
            default: return 7;
            }
        }
        ${strings || refs.lists ? 'printf("live %ld\\n", es_ref_live);' : ''}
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
    const refs = { strings: c.decls.includes('es_str_make'), lists: c.decls.includes('es_list_alloc') };
    const counted = refs.strings || refs.lists;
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
    // A JS array copied as it is, holes kept (structuredClone keeps them; slice does too).
    const copy = (args: readonly FnArg[]): FnArg[] => args.map((a) => (isArray(a) || Array.isArray(a) ? a.slice()
        : typeof a === 'object' ? structuredClone(a) : a));
    fns.forEach((f, k) => {
        for (const args of tuples(f.params.map((p) => p.type))) {
            const call = `${f.name}(${encode(args)})`;
            const js = copy(args);
            // The layer's one stated difference: returning a read from outside an
            // array returns NaN, where JS returns undefined.
            const answer = native[f.name]!(...js);
            const want = decode(answer === undefined && f.ret.k === 'f64' ? NaN : answer, js);
            const ir = copy(args);
            const got = decode(callFn(lowered.fns, f.name, ir), ir);
            if (got !== want) interpreted.push(`${call} = ${want}, interpreter gave ${got}`);
            lines.push(`${k} ${encode(args)}`);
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
        if (live !== 'live 0') return { build, interpreted, compiled: [`strings or arrays still alive after every call: ${live}`], run: null, calls: expected.length };
    }
    const compiled = expected.flatMap((e, i) => (e.endsWith(` = ${got[i]}`) ? [] : [`${e}, C gave ${got[i]}`]));
    return { build, interpreted, compiled, run: null, calls: expected.length };
}
