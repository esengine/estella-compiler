// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    module.test.ts — the language layer, with no engine installed: a
 *          module's exported functions lower, verify, and run the same as
 *          TypeScript, through the interpreter and as C, bit for bit.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    CFLAGS, callFn, emitModuleC, findHostCC, lowerModule, printFn, verifyFn,
    type EirFn, type EirType, type FnArg, type FnObject,
} from '../src/index';
import * as source from './fixtures/functions';
import { uninstallEngine } from '../src/engine';

// The suite's setup installs the fixture engine; this layer is proved without one.
uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/functions.ts');
const lowered = lowerModule([FIXTURE]);
const NATIVE = source as unknown as Record<string, (...xs: FnArg[]) => number | boolean | undefined>;

type TypedArray = Exclude<FnArg, number | boolean | FnObject>;

/** Each number or boolean an object holds, by path, in its shape's order. */
function leaves(t: EirType, path: string[] = []): { path: string[]; type: EirType }[] {
    if (t.k !== 'struct') return [{ path, type: t }];
    return lowered.structs.get(t.name)!.fields.flatMap(([n, ft]) => leaves(ft, [...path, n]));
}

function leafOf(o: FnObject, path: readonly string[]): number | boolean {
    return path.reduce<unknown>((cur, k) => (cur as FnObject)[k], o) as number | boolean;
}

const isArray = (a: FnArg): a is TypedArray => ArrayBuffer.isView(a);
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
    let s = 0x2545f491;
    const next = (): number => {
        s = (s + 0x6d2b79f5) | 0;
        let t = Math.imul(s ^ (s >>> 15), s | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    for (let n = 0; n < 400; n++) {
        const number = (): number => (next() < 0.6
            ? EDGES[Math.floor(next() * EDGES.length)]!
            : (next() - 0.5) * 10 ** Math.floor(next() * 12 - 4));
        const object = (t: EirType): FnObject => Object.fromEntries(lowered.structs.get((t as { name: string }).name)!
            .fields.map(([n, ft]) => [n, ft.k === 'struct' ? object(ft) : ft.k === 'bool' ? next() < 0.5 : number()]));
        yield types.map((t): FnArg => {
            if (t.k === 'bool') return next() < 0.5;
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

function shown(v: number | boolean | FnObject | undefined): string {
    if (v === undefined) return 'void';
    return typeof v === 'object' ? `{${flat(v).map((x) => bits(Number(x))).join(',')}}` : bits(v);
}

/** What a call answered, and every array and object it was given, after it. */
function decode(result: number | boolean | FnObject | undefined, args: readonly FnArg[]): string {
    return [shown(result), ...args.filter((a) => typeof a === 'object')
        .map((a) => (isArray(a) ? `[${Array.from(a as ArrayLike<number>, bits).join(',')}]` : shown(a as FnObject)))].join(' ');
}

function hexOf(v: number): string {
    return Number.isNaN(v) ? '7ff8000000000000' : bits(v);
}

function harness(fns: readonly EirFn[]): string {
    const cases = fns.map((f, k) => {
        const setup: string[] = [];
        const after: string[] = [];
        const args = f.params.map((p, i) => {
            const tok = `tok[${i + 1}]`;
            if (p.type.k === 'bool') return `atoi(${tok})`;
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
#include "functions.h"

static double d(const char *s) { unsigned long long u = strtoull(s, NULL, 16); double v; memcpy(&v, &u, 8); return v; }
static void hex(double v) {
    unsigned long long u;
    if (v != v) { printf("nan"); return; }
    memcpy(&u, &v, 8);
    printf("%08x%08x", (unsigned)(u >> 32), (unsigned)(u & 0xffffffffu));
}
static double vals[64];
/* "n,e0,e1,..." into vals, and a buffer for n elements of the given size. */
static void *vec(char *s, size_t size, uint32_t *n) {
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
    return 0;
}
`;
}

describe('a module of plain functions, with no engine installed', () => {
    it('lowers every export the language layer covers, and says why for the rest', () => {
        expect(lowered.exports).toEqual([
            'lerp', 'clamp', 'dist2', 'signum', 'inside', 'wrap', 'rounding', 'pick', 'either',
            'later', 'ignores', 'blend', 'nested', 'triangle', 'skipping', 'newton', 'collatz', 'firstAbove',
            'nestedLoops', 'bits', 'shifts', 'hash', 'xorshift', 'popcount', 'narrow',
            'sum', 'scale', 'raise', 'bytes', 'narrowInts', 'tail', 'insertionSort',
            'length', 'add', 'advance', 'spawn', 'midpoint', 'orbit', 'forward', 'fill', 'fillTwice',
            'walkers', 'reverse',
        ]);
        const why = lowered.diagnostics.map((d) => d.message);
        expect(why).toHaveLength(1);
        expect(why[0]).toMatch(/^label: a function must return a number, a boolean, an object of them, or nothing/);
        // A helper is lowered for the exports that call it, and is not one.
        expect([...lowered.fns.keys()]).toEqual(expect.arrayContaining(['square', 'magnitude']));
        expect(printFn(lowered.fns.get('clamp')!)).toContain('if (y < lo)');
    });

    it('verifies', () => {
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('refuses a function that can end without returning', () => {
        const dir = mkdtempSync(join(tmpdir(), 'estella-module-'));
        const file = join(dir, 'open.ts');
        writeFileSync(file, 'export function open(x: number): number {\n'
            + '    if (x > 0) { return 1; }\n    return x > 0 ? 2 : 3;\n}\n'
            + 'export function gap(x: number): number {\n    let y = x;\n    if (y > 0) { return y; }\n'
            + '    y = 2;\n    if (y > x) { return y; }\n    throw new Error();\n}\n');
        const r = lowerModule([file]);
        expect(r.exports).toEqual(['open']);
        expect(r.diagnostics[0]!.message).toMatch(/^gap: /);
    });

    it('refuses what would make a copy of an object differ from the object', () => {
        const dir = mkdtempSync(join(tmpdir(), 'estella-module-'));
        const file = join(dir, 'objects.ts');
        writeFileSync(file, [
            'interface P { x: number; y: number }',
            'interface Q { p: P; m: number }',
            'export function viaLet(a: P): number { let b = a; return b.x; }',
            'export function handsBack(a: P): P { return a; }',
            'export function part(q: Q): P { return q.p; }',
            'export function replace(a: P, b: P): number { a = b; return a.x; }',
            'export function inner(q: Q, b: P): number { q.p = b; return q.p.x; }',
            'export function shared(a: P): Q { return { p: a, m: 1 }; }',
            'export function literalArg(a: P): number { return dot(a, { x: 1, y: 2 }); }',
            'function dot(a: P, b: P): number { return a.x * b.x + a.y * b.y; }',
            'export function same(a: P, b: P): boolean { return a === b; }',
            'export function fine(q: Q): P { const r = { x: q.p.x, y: q.m }; return r; }',
        ].join('\n'));
        const r = lowerModule([file]);
        expect(r.exports).toEqual(['fine']);
        const why = Object.fromEntries(r.diagnostics.map((d) => d.message.split(': ')).map(([n, ...m]) => [n, m.join(': ')]));
        expect(why).toEqual({
            viaLet: 'an object is held by a const, not a let',
            handsBack: 'a function returns an object it made, not one it was given or a part of one',
            part: 'a function returns an object it made, not one it was given or a part of one',
            replace: 'an object is not replaced whole; assign its fields',
            inner: 'an object is not replaced whole; assign its fields',
            shared: "field 'p' holds an object, and is given a new one: `{ ... }`",
            literalArg: "a new object stands only as a const's value, a return value or a field of another new object",
            same: "operator '==' applied to an object",
        });
    });

    it('writes an element back through its own conversion', () => {
        // Outside the fixture: a project with noUncheckedIndexedAccess cannot write these.
        const dir = mkdtempSync(join(tmpdir(), 'estella-module-'));
        const file = join(dir, 'compound.ts');
        writeFileSync(file, 'export function bump(a: Uint8Array, b: Float32Array): number {\n'
            + '    a[0] += 1;\n    a[1]++;\n    --a[2];\n    b[0] *= 3;\n    b[1] /= 3;\n    return a[0] + a[1] + a[2] + b[0] + b[1];\n}\n');
        const r = lowerModule([file]);
        expect(r.diagnostics).toEqual([]);
        const a = new Uint8Array([255, 7, 0]);
        const b = new Float32Array([0.1, 1]);
        const out = callFn(r.fns, 'bump', [a, b]);
        expect([...a]).toEqual([0, 8, 255]);
        expect([...b]).toEqual([Math.fround(Math.fround(0.1) * 3), Math.fround(1 / 3)]);
        expect(out).toBe(0 + 8 + 255 + Math.fround(Math.fround(0.1) * 3) + Math.fround(1 / 3));
    });

    it('runs the same as TypeScript, through the interpreter and as C', () => {
        const cc = findHostCC();
        expect(cc, 'a host C compiler').not.toBeNull();
        const exports = lowered.exports.map((n) => lowered.fns.get(n)!);
        const c = emitModuleC(lowered.fns, lowered.exports, lowered.structs);
        const dir = mkdtempSync(join(tmpdir(), 'estella-module-'));
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'estella_lang.h'), c.header);
        writeFileSync(join(dir, 'functions.h'), c.decls);
        writeFileSync(join(dir, 'functions.c'), c.source);
        writeFileSync(join(dir, 'main.c'), harness(exports));
        const exe = join(dir, `functions${process.platform === 'win32' ? '.exe' : ''}`);
        const built = spawnSync(cc!, [...CFLAGS, '-Wall', '-Wextra', '-o', exe,
            join(dir, 'main.c'), join(dir, 'functions.c'), '-lm'], { encoding: 'utf8' });
        expect(built.status, built.stderr).toBe(0);
        expect(built.stderr.trim(), 'the generated C must compile without a warning').toBe('');

        const lines: string[] = [];
        const expected: string[] = [];
        const copy = (args: readonly FnArg[]): FnArg[] => args.map((a) => (isArray(a) ? a.slice()
            : typeof a === 'object' ? structuredClone(a) : a));
        exports.forEach((f, k) => {
            for (const args of tuples(f.params.map((p) => p.type))) {
                const shown = `${f.name}(${encode(args)})`;
                const js = copy(args);
                const want = decode(NATIVE[f.name]!(...js), js);
                const ir = copy(args);
                expect(decode(callFn(lowered.fns, f.name, ir), ir), `${shown} interpreted`).toBe(want);
                lines.push(`${k} ${encode(args)}`);
                expected.push(`${shown} = ${want}`);
            }
        });
        const run = spawnSync(exe, [], { input: `${lines.join('\n')}\n`, encoding: 'utf8', maxBuffer: 1 << 24, timeout: 60_000 });
        expect(run.status, run.error ? `the C did not finish: ${run.error.message}` : run.stderr).toBe(0);
        const got = run.stdout.trim().split(/\r?\n/);
        expect(got).toHaveLength(expected.length);
        const wrong = expected.filter((e, i) => !e.endsWith(` = ${got[i]}`)).map((e) => `${e}, C gave ${got[expected.indexOf(e)]}`);
        expect(wrong.slice(0, 10)).toEqual([]);
    });
});
