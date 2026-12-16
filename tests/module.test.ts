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
    CFLAGS, callFn, emitModuleC, findHostCC, lowerModule, printFn, verifyFn, type EirFn,
} from '../src/index';
import * as source from './fixtures/functions';

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/functions.ts');
const lowered = lowerModule([FIXTURE]);
const NATIVE = source as unknown as Record<string, (...xs: (number | boolean)[]) => number | boolean>;

/** The values JS and C most often disagree on, and some ordinary ones. */
const EDGES = [
    0, -0, 1, -1, 0.5, -0.5, 1.5, -1.5, 2.5, -2.5, 0.49999999999999994, -0.49999999999999994,
    3, 7.25, -7.25, 1e308, -1e308, 5e-324, -5e-324, 2 ** 53, 1 / 3,
    Infinity, -Infinity, NaN,
];

/** A fixed stream, so a failure reproduces. */
function* tuples(arity: number, bools: readonly boolean[]): Generator<(number | boolean)[]> {
    let s = 0x2545f491;
    const next = (): number => {
        s = (s + 0x6d2b79f5) | 0;
        let t = Math.imul(s ^ (s >>> 15), s | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    for (let n = 0; n < 400; n++) {
        yield Array.from({ length: arity }, (_, i) => {
            if (bools[i]) return next() < 0.5;
            const r = next();
            return r < 0.6 ? EDGES[Math.floor(next() * EDGES.length)]! : (next() - 0.5) * 10 ** Math.floor(next() * 12 - 4);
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

function harness(fns: readonly EirFn[]): string {
    const arg = (t: EirFn['params'][number], i: number): string =>
        t.type.k === 'bool' ? `atoi(tok[${i + 1}])` : `d(tok[${i + 1}])`;
    const cases = fns.map((f, k) => {
        const call = `${f.name}(${f.params.map(arg).join(', ')})`;
        return `        case ${k}: ${f.ret.k === 'bool' ? `printf("%d\\n", ${call} ? 1 : 0)` : `out(${call})`}; break;`;
    });
    return `/* Test scaffolding, not compiler output. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "functions.h"

static double d(const char *s) { unsigned long long u = strtoull(s, NULL, 16); double v; memcpy(&v, &u, 8); return v; }
static void out(double v) {
    unsigned long long u;
    if (v != v) { printf("nan\\n"); return; }
    memcpy(&u, &v, 8);
    printf("%08x%08x\\n", (unsigned)(u >> 32), (unsigned)(u & 0xffffffffu));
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
            'later', 'ignores', 'blend', 'nested',
        ]);
        const why = lowered.diagnostics.map((d) => d.message);
        expect(why).toHaveLength(2);
        expect(why[0]).toMatch(/^triangle: ForStatement/);
        expect(why[1]).toMatch(/^label: a function must return a number or a boolean/);
        // A helper is lowered for the exports that call it, and is not one.
        expect([...lowered.fns.keys()]).toEqual(expect.arrayContaining(['square', 'magnitude']));
        expect(printFn(lowered.fns.get('clamp')!)).toContain('if (y < lo)');
    });

    it('verifies', () => {
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns), f.name).toEqual([]);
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

    it('runs the same as TypeScript, through the interpreter and as C', () => {
        const cc = findHostCC();
        expect(cc, 'a host C compiler').not.toBeNull();
        const exports = lowered.exports.map((n) => lowered.fns.get(n)!);
        const c = emitModuleC(lowered.fns, lowered.exports);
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
        exports.forEach((f, k) => {
            for (const args of tuples(f.params.length, f.params.map((p) => p.type.k === 'bool'))) {
                const want = bits(NATIVE[f.name]!(...args));
                expect(bits(callFn(lowered.fns, f.name, args)), `${f.name}(${args.join(', ')}) interpreted`).toBe(want);
                lines.push([k, ...args.map((a) => (typeof a === 'boolean' ? (a ? '1' : '0') : bits(a) === 'nan'
                    ? '7ff8000000000000' : bits(a)))].join(' '));
                expected.push(`${f.name}(${args.join(', ')}) = ${want}`);
            }
        });
        const run = spawnSync(exe, [], { input: `${lines.join('\n')}\n`, encoding: 'utf8', maxBuffer: 1 << 24 });
        expect(run.status).toBe(0);
        const got = run.stdout.trim().split(/\r?\n/);
        expect(got).toHaveLength(expected.length);
        const wrong = expected.filter((e, i) => !e.endsWith(` = ${got[i]}`)).map((e) => `${e}, C gave ${got[expected.indexOf(e)]}`);
        expect(wrong.slice(0, 10)).toEqual([]);
    });
});
