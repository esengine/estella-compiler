// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    lists.test.ts — arrays of numbers in the language layer: every
 *          function of fixtures/lists.ts answers as TypeScript does, through
 *          the interpreter and as C, element by element with holes and keys
 *          that are not indices, with no array left alive (`-DES_REF_COUNT`);
 *          and the uses where undefined and NaN part ways refused.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitModuleC, lowerModule, uninstallEngine, verifyFn } from '../src/index';
import { differential, type Native } from './differential';
import * as source from './fixtures/lists';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/lists.ts');

describe('arrays of numbers', () => {
    const lowered = lowerModule([FIXTURE]);

    it('every function lowers', () => {
        expect(lowered.diagnostics).toEqual([]);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('answers as TypeScript does, three ways, and leaks nothing', () => {
        const r = differential(lowered, source as unknown as Native, lowered.exports, { calls: 300, seed: 11 });
        expect(r.build).toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 5)).toEqual([]);
        expect(r.compiled.slice(0, 5)).toEqual([]);
    });

    it('keeps every loop over an array off threads: its count is not atomic', () => {
        expect(emitModuleC(lowered.fns, ['sum', 'squares']).source).not.toContain('omp parallel');
    });

    it('refuses, or throws, where undefined and NaN part ways', () => {
        const file = join(mkdtempSync(join(tmpdir(), 'estella-lists-')), 'm.ts');
        writeFileSync(file, `export function storesHole(xs: number[]): number { xs.push(xs[9]!); return 0; }
export function nanKey(xs: number[], k: number): number { xs[k] = 1; return 0; }
export function looksForHole(xs: number[], ys: number[]): boolean { return xs.includes(ys[0]!); }
export function badLength(xs: number[], n: number): number { xs.length = n; return 0; }
export function sliceToHole(xs: number[]): number[] { return xs.slice(0, xs[3]!); }
export function fine(xs: number[], k: number): number { xs[k | 0] = 1; xs.length = (k | 0) & 7; return xs.indexOf(xs[2]!); }
`);
        const l = lowerModule([file]);
        const why = Object.fromEntries(l.diagnostics.map((d) => [d.message.split(':')[0], d.message]));
        expect(Object.keys(why).sort()).toEqual(['nanKey', 'sliceToHole']);
        // An element that is not there, stored or looked for among numbers, throws.
        expect([...l.guarded].sort()).toEqual(['looksForHole', 'storesHole']);
        expect(why.nanKey).toMatch(/key that may be NaN/);
        // A length that is none throws, as in JS.
        expect(l.exports).toEqual(['storesHole', 'looksForHole', 'badLength', 'fine']);
    });
});
