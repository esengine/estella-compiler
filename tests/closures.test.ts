// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    closures.test.ts — functions as values in the language layer: fixtures/closures.ts run through
 *          a sequence of calls three ways, each call seeing what the ones before it left, nothing left alive.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callFn, lowerModule, uninstallEngine, verifyFn } from '../src/index';
import { differential, type Native } from './differential';
import * as source from './fixtures/closures';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/closures.ts');

describe('functions as values', () => {
    const lowered = lowerModule([FIXTURE]);

    it('every function lowers', () => {
        expect(lowered.diagnostics.map((d) => d.message)).toEqual([]);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('answers as TypeScript does, three ways, and leaks nothing', () => {
        const r = differential(lowered, source as unknown as Native, lowered.exports, { calls: 200, seed: 37, interleave: true });
        expect(r.build).toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 5)).toEqual([]);
        expect(r.compiled.slice(0, 5)).toEqual([]);
    });

    it('refuses only what a function that cannot be compiled reaches', () => {
        const file = join(mkdtempSync(join(tmpdir(), 'estella-closures-')), 'm.ts');
        writeFileSync(file, `type F = (x: number) => number;
function bad(x: number): number { return Number(String(x).match(/x/)); }
function good(x: number): number { return x + 1; }
function run(f: F, x: number): number { return f(x); }
export function viaBad(x: number): number { return run(bad, x); }
export function viaGood(x: number): number { return run(good, x) + run((v) => v * 2, x); }
export function within(x: number): number { const f = (v: number): number => Number(String(v).match(/y/)); return f(x); }
`);
        const l = lowerModule([file]);
        expect(l.exports).toEqual(['viaGood']);
        expect(callFn(l.fns, 'viaGood', [3])).toBe(10);
    });
});
