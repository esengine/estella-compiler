// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    gcc-ranges.test.ts — the programs that showed GCC 16 narrowing a factor
 *          of a product as if the product could not be NaN, and folding a
 *          subtraction from zero to a negation, and dropping a loop's exit (see GCC_FLAGS). Built with CFLAGS
 *          and compilerFlags each must answer as ECMAScript does: whatever the
 *          host compiler, the flags it is given keep this meaning at the levels
 *          code is built at.
 */
import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CFLAGS, compilerFlags, emitModuleC, findHostCC, lowerModule, uninstallEngine } from '../src/index';

uninstallEngine();

const PROGRAM = `#include <stdio.h>
#include <stdint.h>
#include <math.h>
static inline int at(double i, uint32_t n) {
    uint32_t k;
    if (!(i >= 0.0 && i < 4294967296.0)) return 0;
    k = (uint32_t)i;
    return k < n && (double)k == i;
}
static inline double ld(const uint16_t *p, uint32_t n, double i) { return at(i, n) ? (double)p[(uint32_t)i] : (double)NAN; }
static inline double mx(double a, double b) {
    if (isnan(a) || isnan(b)) return (double)NAN;
    if (a == b) return signbit(a) ? b : a;
    return a > b ? a : b;
}
__attribute__((noinline)) double g(double i, double v, const uint16_t *a, uint32_t n) {
    if (ld(a, n, i) * v > -2147483649.0) return 1.0;
    return mx(v + 256.0 / v, -6.0);
}
int main(void) { uint16_t a[1] = { 65535 }; printf("%.4f\\n", g(3.0, 3.0, a, 1)); return 0; }
`;

it('a NaN factor leaves the other unbounded, at every level', () => {
    const cc = findHostCC();
    expect(cc, 'a host C compiler').not.toBeNull();
    const dir = mkdtempSync(join(tmpdir(), 'estella-gcc-ranges-'));
    writeFileSync(join(dir, 'p.c'), PROGRAM);
    for (const level of ['-O1', '-O2', '-O3']) {
        const exe = join(dir, `p${level}${process.platform === 'win32' ? '.exe' : ''}`);
        const flags = [...CFLAGS.filter((f) => !/^-O/.test(f)), level, ...compilerFlags(cc!)];
        const built = spawnSync(cc!, [...flags, '-o', exe, join(dir, 'p.c'), '-lm'], { encoding: 'utf8' });
        expect(built.status, built.stderr).toBe(0);
        expect(spawnSync(exe, [], { encoding: 'utf8' }).stdout.trim(), `${cc} ${level}`).toBe('88.3333');
    }
});

/** `0 - x` at x = +0 is +0, which a negation is not: of an unsigned converted, of a fabs, as the emitter writes them. */
const ZERO_MINUS = `#include <stdio.h>
#include <stdint.h>
#include <string.h>
#include <math.h>
__attribute__((noinline)) double fromInt(uint32_t u) { return (0.0 * 5e-324) - (double)u; }
__attribute__((noinline)) double fromAbs(double x) { return 0.0 - fabs(x); }
static unsigned long long bits(double v) { uint64_t b; memcpy(&b, &v, 8); return (unsigned long long)b; }
int main(void) { printf("%016llx %016llx\\n", bits(fromInt(0u)), bits(fromAbs(0.0))); return 0; }
`;

it('a subtraction from zero is +0 at zero, at every level code is built at', () => {
    const cc = findHostCC();
    expect(cc, 'a host C compiler').not.toBeNull();
    const dir = mkdtempSync(join(tmpdir(), 'estella-gcc-zero-'));
    writeFileSync(join(dir, 'z.c'), ZERO_MINUS);
    for (const level of ['-O0', '-O2', '-O3']) {
        const exe = join(dir, `z${level}${process.platform === 'win32' ? '.exe' : ''}`);
        const flags = [...CFLAGS.filter((f) => !/^-O/.test(f)), level, ...compilerFlags(cc!)];
        const built = spawnSync(cc!, [...flags, '-o', exe, join(dir, 'z.c'), '-lm'], { encoding: 'utf8' });
        expect(built.status, built.stderr).toBe(0);
        expect(spawnSync(exe, [], { encoding: 'utf8' }).stdout.trim(), `${cc} ${level}`).toBe('0000000000000000 0000000000000000');
    }
});

/** A loop left in its first pass by a quotient's test, its counter a constant where it starts. */
const LOOP_EXIT = `#include <stdio.h>
#include <stdint.h>
static inline int whole(double x) { return x >= -4503599627370496.0 && x <= 4503599627370496.0 && (double)(int64_t)x == x; }
__attribute__((noinline)) int f(double l, double p) {
    int64_t h = 12;
    if (whole(l) && whole(p)) {
        int64_t ls = (int64_t)l;
        while (ls < h) {
            if (!((0.5 / (double)h) >= 4294967295.0)) return 8;
            ls = (int64_t)((int32_t)ls + 1); h = (int64_t)((int32_t)h - 1);
        }
    }
    return 1;
}
int main(void) { printf("%d\\n", f(6.0, 5.0)); return 0; }
`;

it('a loop keeps the exit a quotient decides, at every level code is built at', () => {
    const cc = findHostCC();
    expect(cc, 'a host C compiler').not.toBeNull();
    const dir = mkdtempSync(join(tmpdir(), 'estella-gcc-loop-'));
    writeFileSync(join(dir, 'l.c'), LOOP_EXIT);
    for (const level of ['-O0', '-O2', '-O3']) {
        const exe = join(dir, `l${level}${process.platform === 'win32' ? '.exe' : ''}`);
        const flags = [...CFLAGS.filter((f) => !/^-O/.test(f)), level, ...compilerFlags(cc!)];
        const built = spawnSync(cc!, [...flags, '-o', exe, join(dir, 'l.c'), '-lm'], { encoding: 'utf8' });
        expect(built.status, built.stderr).toBe(0);
        expect(spawnSync(exe, [], { encoding: 'utf8' }).stdout.trim(), `${cc} ${level}`).toBe('8');
    }
});

/** What is not above a bound may be below it: the dominator pass took it for NaN, and `x !== x` for true. */
const BELOW = `export function below(p: number, a: Uint8Array): number {
    let n = a[3]! - p;
    n = p >> (n * 2);
    return p !== p || (p > p && p >= p) ? (1 / 0) * p : (p + p) / (p % p);
}
export function other(p: number, q: number): number { return p % q; }
`;

it('a number below every int64 is not NaN', () => {
    const dir = mkdtempSync(join(tmpdir(), 'estella-gcc-below-'));
    const file = join(dir, 'below.ts');
    writeFileSync(file, BELOW);
    const lowered = lowerModule([file]);
    expect(lowered.diagnostics).toEqual([]);
    const c = emitModuleC(lowered.fns, lowered.exports, lowered.structs);
    // Out of line, as it is in a module with many uses of it: what made the pass thread the test.
    writeFileSync(join(dir, 'estella_lang.h'), c.header.replace('static inline double es_rem', '__attribute__((noinline)) static double es_rem'));
    writeFileSync(join(dir, 'below.c'), `${c.source.replace(/^static (double es_fn_below\()/gm, '__attribute__((noinline)) static $1')}
#include <stdio.h>
int main(void) { volatile double p = -1e308; uint8_t a[1] = { 0 }; printf("%g\\n", es_fn_below(p, a, 0)); return 0; }
`);
    const cc = findHostCC()!;
    for (const level of ['-O1', '-O2', '-O3']) {
        const exe = join(dir, `b${level}${process.platform === 'win32' ? '.exe' : ''}`);
        const built = spawnSync(cc, [...CFLAGS.filter((f) => !/^-O/.test(f)), level, ...compilerFlags(cc), '-o', exe, join(dir, 'below.c'), '-lm'], { encoding: 'utf8' });
        expect(built.status, built.stderr).toBe(0);
        expect(spawnSync(exe, [], { encoding: 'utf8' }).stdout.trim(), `${cc} ${level}`).toBe('inf');
    }
});
