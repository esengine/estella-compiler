// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    parallel.test.ts — a parallel loop handed two views of one buffer
 *          runs as written: JS lets `dst` and `src` overlap, and then each pass
 *          reads what the one before wrote. The C, built with OpenMP and its
 *          threshold at 0, must answer as JS does, overlapping or not.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    CFLAGS, builtinShapes, compilerFlags, emitModuleC, findHostCC, inlineSystem, lowerModule, lowerProgram, openmpFlags,
    parallelRows, uninstallEngine, type Stmt,
} from '../src/index';
import { installEngine } from '../src/engine';
import { fixtureEngine } from './fixtureEngine';

uninstallEngine();

const SOURCE = `export function shift(dst: Float64Array, src: Float64Array): number {
    for (let i = 0; i < dst.length; i++) dst[i] = src[i] * 2 + 1;
    return dst.length;
}
export function fromBelow(a: Float64Array): number {
    for (let i = -3; i < a.length; i++) a[i] = a[i] * 2 + 1;
    return a.length;
}
`;

const N = 200_000;

/** The buffer's every double, as one hex string per 997th element and the sum's bits: enough to tell. */
function digest(buf: Float64Array): string {
    let h = 0;
    const b = Buffer.alloc(8);
    for (let i = 0; i < buf.length; i++) {
        b.writeDoubleLE(buf[i]!);
        h = (Math.imul(h, 31) + b.readUInt32LE(0) + b.readUInt32LE(4)) | 0;
    }
    return (h >>> 0).toString(16);
}

function js(overlap: boolean): string {
    const buf = new Float64Array(N + 1).map((_, i) => (i % 7) - 3);
    const dst = overlap ? buf.subarray(1) : new Float64Array(N);
    const src = buf.subarray(0, N);
    for (let i = 0; i < dst.length; i++) dst[i] = src[i]! * 2 + 1;
    return overlap ? digest(buf) : digest(dst);
}

describe('a parallel loop over two views of one buffer', () => {
    const cc = findHostCC();
    it.skipIf(!cc || openmpFlags(cc).length === 0)('runs as written where they overlap, on threads where they do not', () => {
        const lowered = lowerModule([(() => {
            const file = join(mkdtempSync(join(tmpdir(), 'estella-par-')), 'shift.ts');
            writeFileSync(file, SOURCE);
            return file;
        })()]);
        const c = emitModuleC(lowered.fns, ['shift', 'fromBelow']);
        expect(c.source).toContain('#pragma omp parallel for');
        const dir = mkdtempSync(join(tmpdir(), 'estella-par-'));
        writeFileSync(join(dir, 'estella_lang.h'), c.header);
        writeFileSync(join(dir, 'm.h'), c.decls);
        writeFileSync(join(dir, 'm.c'), c.source);
        writeFileSync(join(dir, 'main.c'), `/* Test scaffolding, not compiler output. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "m.h"
static unsigned digest(const double *p, size_t n) {
    unsigned h = 0; size_t i; uint32_t w[2];
    for (i = 0; i < n; i++) { memcpy(w, &p[i], 8); h = h * 31u + w[0] + w[1]; }
    return h;
}
int main(int argc, char **argv) {
    size_t n = ${N}, i;
    double *buf = malloc((n + 1) * sizeof *buf), *dst = malloc(n * sizeof *dst);
    int overlap = argc > 1 && strcmp(argv[1], "overlap") == 0;
    for (i = 0; i <= n; i++) buf[i] = (double)((int)(i % 7) - 3);
    if (argc > 1 && strcmp(argv[1], "below") == 0) {
        /* Passes -3 to -1 touch nothing in JS: what lies before the array must stay as it was. */
        double *a = buf + 8;
        fromBelow(a, (uint32_t)(n - 8));
        for (i = 0; i < 8; i++) if (buf[i] != (double)((int)(i % 7) - 3)) { printf("wrote before the array at %d\\n", (int)i - 8); return 1; }
        printf("%x\\n", digest(a, n - 8));
        return 0;
    }
    if (overlap) { shift(buf + 1, (uint32_t)n, buf, (uint32_t)n); printf("%x\\n", digest(buf, n + 1)); }
    else { shift(dst, (uint32_t)n, buf, (uint32_t)n); printf("%x\\n", digest(dst, n)); }
    return 0;
}
`);
        const exe = join(dir, `m${process.platform === 'win32' ? '.exe' : ''}`);
        const built = spawnSync(cc!, [...CFLAGS, ...compilerFlags(cc!), ...openmpFlags(cc!), '-DES_PARALLEL_MIN=0',
            '-Wall', '-Wextra', '-o', exe, join(dir, 'main.c'), join(dir, 'm.c'), '-lm'], { encoding: 'utf8' });
        expect(built.status, built.stderr).toBe(0);
        expect(built.stderr.trim()).toBe('');
        for (const overlap of [false, true]) {
            const out = spawnSync(exe, overlap ? ['overlap'] : [], { encoding: 'utf8' }).stdout.trim();
            expect(out, overlap ? 'overlapping views' : 'separate arrays').toBe(js(overlap));
        }
        // A loop starting below 0 runs its passes below the array as nothing, on threads or not.
        const below = new Float64Array(N - 8).map((_, i) => ((i + 8) % 7) - 3);
        for (let i = -3; i < below.length; i++) if (i >= 0) below[i] = below[i]! * 2 + 1;
        expect(spawnSync(exe, ['below'], { encoding: 'utf8' }).stdout.trim(), 'a loop from -3').toBe(digest(below));
    });
});

describe('row loops a host may run at once', () => {
    it('are the ones whose rows write only themselves, and no others', () => {
        installEngine(fixtureEngine);
        const here = (f: string): string => join(fileURLToPath(new URL('.', import.meta.url)), 'fixtures', f);
        const verdicts = new Map<string, string>();
        for (const file of ['move.ts', 'in-subset.ts', 'random.ts', 'calls.ts', 'event-no-payload.ts', 'module-state.ts']) {
            const l = lowerProgram([here(file)], builtinShapes());
            for (const sys of l.module.systems) {
                const loops: Stmt[] = [];
                const walk = (b: readonly Stmt[]): void => {
                    for (const x of b) {
                        if (x.s === 'rowLoop') loops.push(x);
                        else if (x.s === 'if') { walk(x.then); walk(x.otherwise); }
                    }
                };
                walk(inlineSystem(sys, l.module.fns).body);
                verdicts.set(sys.name, loops.map((x) => (parallelRows(x as Stmt & { s: 'rowLoop' }) ? 'rows' : 'serial')).join(','));
            }
        }
        uninstallEngine();
        expect(Object.fromEntries(['MoveSystem', 'FixtureModuleTicker', 'FixtureJitter', 'FixtureCalls', 'FixturePing', 'ReadsLoud', 'FixtureGate']
            .map((n) => [n, verdicts.get(n)]))).toEqual({
            MoveSystem: 'rows', FixtureModuleTicker: 'rows',
            // A random draw, a deferred call, a command or event, a read of events, a break: in row order.
            FixtureJitter: 'serial', FixtureCalls: 'serial', FixturePing: 'serial', ReadsLoud: 'serial', FixtureGate: 'serial',
        });
    });
});
