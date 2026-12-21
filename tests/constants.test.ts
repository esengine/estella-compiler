// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    constants.test.ts — a module's constants that code run as it loads reads too: compiled where nothing writes
 *          them, refused where something may; and a value that may be undefined stored where none may be, which throws.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callFn, lowerModule, uninstallEngine } from '../src/index';
import { differential, type Native } from './differential';

uninstallEngine();

const lower = (source: string): ReturnType<typeof lowerModule> => {
    const file = join(mkdtempSync(join(tmpdir(), 'estella-constants-')), 'module.ts');
    writeFileSync(file, source);
    return lowerModule([file]);
};

describe('a constant read as the module loads', () => {
    // Each reads `K` where the module loads, and in a function.
    const compiles = (declared: string, use: string, more = '', loading = 'K'): boolean => lower(`${declared}\n${more}\nconsole.log(${loading});\nexport function f(n: number): number { return ${use}; }`).exports.includes('f');

    it('is compiled where nothing writes it, or anything it holds', () => {
        expect(compiles('const K = 3 * 2;', 'K + n')).toBe(true);
        expect(compiles('const K: readonly number[] = [1, 2];', 'K[n | 0] ?? 0')).toBe(true);
        expect(compiles("export const K = { a: 1, b: 2 } as const;", 'K.a + n', '', 'K.a')).toBe(true);
        expect(compiles('const K = new Map([[1, 2]]);', 'K.get(n) ?? 0', 'const seen = (m: Map<number, number>): number => m.size;', 'seen(K)')).toBe(true);
        expect(compiles('const K = [{ a: 1 }];', 'K[0]!.a + n', '', 'K.map((x) => x.a).length')).toBe(true);
    });

    it('is compiled where only what runs later writes it', () => {
        expect(compiles('const K = [1, 2];', 'K[0]!', 'export function g(): void { K.push(3); }', 'K.length')).toBe(true);
        expect(compiles('let K = 1;', 'K')).toBe(true);
        // build.ts keeps to JS what anyone outside may write.
        expect(compiles('export const K = { a: [1] };', 'K.a[0]!', '', 'K.a.length')).toBe(true);
        expect(compiles('const K = [{ a: 1 }];', 'K[0]!.a', 'export function g(): void { for (const x of K) x.a = 2; }', 'K.length')).toBe(true);
    });

    it('is left to JS where what runs as the module loads may write it, and does not compile', () => {
        // What it is handed to is not here to be read.
        expect(compiles('const K = [1, 2];', 'K[0]!')).toBe(false);
        expect(compiles('const K = { a: 1 };', 'K.a', 'const other = K;', 'other')).toBe(false);
        expect(compiles('const K = { a: 1 };', 'K.a', 'const other = [K];', 'other[0]!.a = 5')).toBe(false);
        expect(compiles('const from = [{ a: 1 }];\nconst K = from[0]!;', 'K.a', '', 'from.push({ a: 2 })')).toBe(false);
        expect(compiles('const K = [{ a: 1 }];', 'K[0]!.a', 'const put = (x: { a: number }): number => { x.a = 3; return 1; };', 'put(K[0]!)')).toBe(false);
        expect(compiles('let K = 1;', 'K', '', 'K++')).toBe(false);
    });
});

describe('a value that may be undefined, stored where none may be', () => {
    const lowered = lower(`interface P { x: number; y: number; tags: string[] }
export function put(p: P, xs: Float32Array, i: number): number { p.x = xs[i]!; p.y = 1; return p.x; }
export function pushed(ys: number[], i: number): number { const xs: number[] = []; xs.push(ys[i]!); return xs[0]!; }`);

    it('is compiled, and throws where JS would store undefined', () => {
        expect(lowered.exports).toEqual(['put', 'pushed']);
        expect([...lowered.guarded].sort()).toEqual(['pushed', 'put']);
        expect(callFn(lowered.fns, 'put', [{ x: 0, y: 0, tags: [] }, new Float32Array([1.5]), 0] as never)).toBe(1.5);
        expect(() => callFn(lowered.fns, 'put', [{ x: 0, y: 0, tags: [] }, new Float32Array([1.5]), 4] as never)).toThrow(TypeError);
    });

    it('answers in C as the interpreter does', () => {
        const native = Object.fromEntries(lowered.exports.map((n) => [n, (...a: unknown[]) => callFn(lowered.fns, n, a as never)])) as unknown as Native;
        const r = differential(lowered, native, lowered.exports, { calls: 80, seed: 9 });
        expect([r.build, r.run, r.interpreted, r.compiled]).toEqual([null, null, [], []]);
    });
});
