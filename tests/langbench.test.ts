// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    langbench.test.ts — kernels written as JS programs are (arrays of
 *          numbers, arrays of objects, objects holding arrays, strings in
 *          arrays; fixtures/bench/lang.ts), compiled by the language layer:
 *          the C must give the same answer as node, bit for bit.
 *          ESTELLA_BENCH=1 runs them at full size and prints how
 *          long each side took (the least of ESTELLA_BENCH_RUNS runs).
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CFLAGS, compilerFlags, emitModuleC, findHostCC, lowerModule, uninstallEngine } from '../src/index';
import * as lang from './fixtures/bench/lang';

uninstallEngine();

const HERE = fileURLToPath(new URL('.', import.meta.url));
const FULL = process.env.ESTELLA_BENCH === '1';

/** Each kernel's n: small, then full size. */
const KERNELS: readonly { name: keyof typeof lang; small: number; full: number }[] = [
    { name: 'particles', small: 2000, full: 5_000_000 },
    { name: 'sieve', small: 10_000, full: 20_000_000 },
    { name: 'churn', small: 10_000, full: 20_000_000 },
    { name: 'grid', small: 10_000, full: 20_000_000 },
    { name: 'words', small: 2_000, full: 2_000_000 },
];

function bits(v: number): string {
    const b = Buffer.alloc(8);
    b.writeDoubleBE(v);
    return b.toString('hex');
}

describe('kernels over arrays, objects and strings', () => {
    const lowered = lowerModule([resolve(HERE, 'fixtures/bench/lang.ts')]);
    const names = KERNELS.map((k) => k.name);
    const dir = mkdtempSync(join(tmpdir(), 'estella-langbench-'));
    const c = emitModuleC(lowered.fns, names, lowered.structs);
    writeFileSync(join(dir, 'estella_lang.h'), c.header);
    writeFileSync(join(dir, 'kernel.h'), c.decls);
    writeFileSync(join(dir, 'kernel.c'), c.source);
    writeFileSync(join(dir, 'main.c'), `/* Test scaffolding, not compiler output. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include "kernel.h"
int main(int argc, char **argv) {
    int k = atoi(argv[1]);
    double n = atof(argv[2]), r = 0.0, u;
    struct timespec t0, t1;
    unsigned long long b;
    (void)argc;
    timespec_get(&t0, TIME_UTC);
    switch (k) {
${names.map((name, k) => `        case ${k}: r = ${name}(n); break;`).join('\n')}
        default: return 7;
    }
    timespec_get(&t1, TIME_UTC);
    u = (double)(t1.tv_sec - t0.tv_sec) + (double)(t1.tv_nsec - t0.tv_nsec) / 1e9;
    memcpy(&b, &r, 8);
    printf("%08x%08x %.4f\\n", (unsigned)(b >> 32), (unsigned)(b & 0xffffffffu), u);
    return 0;
}
`);
    const cc = findHostCC()!;
    const exe = join(dir, `bench${process.platform === 'win32' ? '.exe' : ''}`);
    const built = spawnSync(cc, [...CFLAGS, ...compilerFlags(cc), '-Wall', '-Wextra', '-o', exe,
        join(dir, 'main.c'), join(dir, 'kernel.c'), '-lm'], { encoding: 'utf8' });

    it('every kernel lowers, and its C builds without a warning', () => {
        expect(lowered.diagnostics.map((d) => d.message)).toEqual([]);
        expect(built.status, built.stderr).toBe(0);
        expect(built.stderr.trim()).toBe('');
    });

    for (const [k, kernel] of KERNELS.entries()) {
        it(`${kernel.name}: C answers as node does${FULL ? ', and the time each takes' : ''}`, () => {
            const fn = lang[kernel.name] as (n: number) => number;
            const sizes = FULL ? [kernel.small, kernel.full] : [kernel.small];
            for (const [pass, n] of sizes.entries()) {
                // The least of several runs on each side: a busy machine only ever adds time.
                const runs = pass === 1 ? Number(process.env.ESTELLA_BENCH_RUNS ?? 5) : 1;
                let want = 0;
                let jsSeconds = Infinity;
                let cSeconds = Infinity;
                for (let r = 0; r < runs; r++) {
                    const t0 = performance.now();
                    want = fn(n);
                    jsSeconds = Math.min(jsSeconds, (performance.now() - t0) / 1000);
                    const out = spawnSync(exe, [String(k), String(n)], { encoding: 'utf8' });
                    expect(out.status).toBe(0);
                    const [got, took] = out.stdout.trim().split(' ');
                    expect(got, `${kernel.name}(${n})`).toBe(bits(want));
                    cSeconds = Math.min(cSeconds, Number(took));
                }
                if (FULL && pass === 1) {
                    console.log(`BENCH ${kernel.name.padEnd(10)} node ${jsSeconds.toFixed(3)}s  C ${cSeconds.toFixed(3)}s  `
                        + `= ${(jsSeconds / cSeconds).toFixed(2)}x  (${want})`);
                }
            }
        }, 600_000);
    }
});
