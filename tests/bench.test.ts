// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    bench.test.ts — three Benchmarks Game programs written as kernels,
 *          compiled by the language layer: the C must give the same answer as
 *          node, bit for bit. ESTELLA_BENCH=1 runs them at full size and prints
 *          how long each side took.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CFLAGS, compilerFlags, emitModuleC, findHostCC, lowerModule, openmpFlags, uninstallEngine, type FnArg } from '../src/index';
import * as nbody from './fixtures/bench/nbody';
import * as spectral from './fixtures/bench/spectral';
import * as fannkuch from './fixtures/bench/fannkuch';
import * as mandelbrot from './fixtures/bench/mandelbrot';
import * as blend from './fixtures/bench/blend';

uninstallEngine();

const HERE = fileURLToPath(new URL('.', import.meta.url));
const FULL = process.env.ESTELLA_BENCH === '1';

interface Bench {
    readonly name: string;
    readonly module: { readonly ARRAYS: readonly number[] };
    /** Array length for the -1 entries, and run's last argument: small, then full size. */
    readonly small: readonly [number, number];
    readonly full: readonly [number, number];
}

const BENCHES: readonly Bench[] = [
    { name: 'nbody', module: nbody, small: [5, 2000], full: [5, 5_000_000] },
    { name: 'spectral', module: spectral, small: [100, 10], full: [2000, 10] },
    { name: 'fannkuch', module: fannkuch, small: [7, 1e9], full: [10, 1e9] },
    { name: 'mandelbrot', module: mandelbrot, small: [64 * 64, 64], full: [1000 * 1000, 1000] },
    { name: 'blend', module: blend, small: [1000, 3], full: [4_000_000, 30] },
];

const C_ELEM: Record<string, string> = { f64: 'double', f32: 'float', i32: 'int32_t' };
const CTOR: Record<string, new (n: number) => Float64Array | Float32Array | Int32Array> = {
    f64: Float64Array, f32: Float32Array, i32: Int32Array,
};

function bits(v: number): string {
    const b = Buffer.alloc(8);
    b.writeDoubleBE(v);
    return b.toString('hex');
}

describe('Benchmarks Game kernels', () => {
    for (const bench of BENCHES) {
        it(`${bench.name}: C answers as node does${FULL ? ', and the time each takes' : ''}`, () => {
            const lowered = lowerModule([resolve(HERE, `fixtures/bench/${bench.name}.ts`)]);
            expect(lowered.diagnostics).toEqual([]);
            const run = lowered.fns.get('run')!;
            const elems = run.params.slice(0, -1).map((p) => (p.type as { elem: string }).elem);
            const c = emitModuleC(lowered.fns, ['init', 'run'], lowered.structs);
            const dir = mkdtempSync(join(tmpdir(), `estella-bench-${bench.name}-`));
            writeFileSync(join(dir, 'estella_lang.h'), c.header);
            writeFileSync(join(dir, 'kernel.h'), c.decls);
            writeFileSync(join(dir, 'kernel.c'), c.source);
            const arrays = elems.map((e, i) => `${C_ELEM[e]} *a${i}`);
            const names = elems.map((_, i) => `a${i}, len[${i}]`).join(', ');
            writeFileSync(join(dir, 'main.c'), `/* Test scaffolding, not compiler output. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include "kernel.h"
int main(int argc, char **argv) {
    uint32_t n = (uint32_t)atoi(argv[1]);
    double arg = atof(argv[2]);
    uint32_t len[] = { ${bench.module.ARRAYS.map((k) => (k < 0 ? 'n' : `${k}u`)).join(', ')} };
    ${arrays.map((a, i) => `${a} = calloc(len[${i}], sizeof *a${i});`).join('\n    ')}
    struct timespec t0, t1;
    double r, u;
    unsigned long long b;
    (void)argc;
    (void)n;
    init(${names});
    timespec_get(&t0, TIME_UTC);
    r = run(${names}, arg);
    timespec_get(&t1, TIME_UTC);
    u = (double)(t1.tv_sec - t0.tv_sec) + (double)(t1.tv_nsec - t0.tv_nsec) / 1e9;
    memcpy(&b, &r, 8);
    printf("%08x%08x %.4f\\n", (unsigned)(b >> 32), (unsigned)(b & 0xffffffffu), u);
    return 0;
}
`);
            // One thread, and as many as OpenMP gives where the compiler has it.
            const cc = findHostCC()!;
            const builds = [['', []], ['threads', openmpFlags(cc)]] as const;
            const exes: string[] = [];
            for (const [tag, extra] of builds) {
                if (tag && extra.length === 0) continue;
                const exe = join(dir, `bench${tag}${process.platform === 'win32' ? '.exe' : ''}`);
                const built = spawnSync(cc, [...CFLAGS, ...compilerFlags(cc), ...extra, '-Wall', '-Wextra', '-o', exe,
                    join(dir, 'main.c'), join(dir, 'kernel.c'), '-lm'], { encoding: 'utf8' });
                expect(built.status, built.stderr).toBe(0);
                expect(built.stderr.trim(), 'the generated C must compile without a warning').toBe('');
                exes.push(exe);
            }

            const sizes = FULL ? [bench.small, bench.full] : [bench.small];
            for (const [pass, [n, arg]] of sizes.entries()) {
                // The least of several runs on each side: a busy machine only ever adds time.
                const runs = pass === 1 ? Number(process.env.ESTELLA_BENCH_RUNS ?? 5) : 1;
                let want = 0;
                let jsSeconds = Infinity;
                const cSeconds = exes.map(() => Infinity);
                for (let r = 0; r < runs; r++) {
                    const js = elems.map((e, i) => new CTOR[e]!(bench.module.ARRAYS[i]! < 0 ? n : bench.module.ARRAYS[i]!));
                    const fns = bench.module as unknown as Record<string, (...xs: FnArg[]) => number>;
                    fns.init!(...js);
                    const t0 = performance.now();
                    want = fns.run!(...js, arg);
                    jsSeconds = Math.min(jsSeconds, (performance.now() - t0) / 1000);
                    exes.forEach((exe, k) => {
                        const out = spawnSync(exe, [String(n), String(arg)], { encoding: 'utf8' });
                        expect(out.status).toBe(0);
                        const [got, took] = out.stdout.trim().split(' ');
                        expect(got, `${bench.name}(${n}, ${arg})`).toBe(bits(want));
                        cSeconds[k] = Math.min(cSeconds[k]!, Number(took));
                    });
                }
                if (FULL && pass === 1) {
                    const threads = cSeconds[1] === undefined ? ''
                        : `  C threads ${cSeconds[1].toFixed(3)}s = ${(jsSeconds / cSeconds[1]).toFixed(2)}x`;
                    console.log(`BENCH ${bench.name.padEnd(9)} node ${jsSeconds.toFixed(3)}s  C ${cSeconds[0]!.toFixed(3)}s  `
                        + `= ${(jsSeconds / cSeconds[0]!).toFixed(2)}x${threads}  (${want})`);
                }
            }
        }, 600_000);
    }
});
