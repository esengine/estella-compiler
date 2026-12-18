// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    regions.test.ts — loops speculated in (facts.ts regions): every function of fixtures/regions.ts answers as
 *          TypeScript does, through the interpreter and as C, whole or fractional at the entry and partway through;
 *          and the C holds the speculated numbers as int64 behind one entry check, and a counter a bound only read
 *          bounds as an int32 behind a check that an int32 holds the bound.
 */
import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitModuleC, lowerModule, uninstallEngine, verifyFn } from '../src/index';
import { differential, type Native } from './differential';
import * as source from './fixtures/regions';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/regions.ts');

describe('loops speculated in', () => {
    const lowered = lowerModule([FIXTURE]);

    it('every function lowers', () => {
        expect(lowered.diagnostics).toEqual([]);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('answers as TypeScript does, three ways', () => {
        const r = differential(lowered, source as unknown as Native, lowered.exports, { calls: 400, seed: 31 });
        expect(r.build).toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 5)).toEqual([]);
        expect(r.compiled.slice(0, 5)).toEqual([]);
    });

    it('holds a loop\'s bound, stride and index as int64 behind one entry check', () => {
        const c = emitModuleC(lowered.fns, ['strided']).source;
        const body = c.slice(c.indexOf('static double es_fn_strided('));
        expect(body).toMatch(/if \(es_guard_whole\(\w+\) && es_guard_whole\(\w+\)/);
        expect(body).toMatch(/int64_t w_\d+_s = \(int64_t\)w_\d+;/);
        expect(body).toMatch(/int64_t i_\d+_s = /);
    });

    it('checks at the entry that an int32 holds a bound, and holds the counter it bounds as an int32', () => {
        const c = emitModuleC(lowered.fns, ['halves']).source;
        const body = c.slice(c.indexOf('static double es_fn_halves('));
        expect(body).toMatch(/if \(es_guard_whole\(n_\d+\) && n_\d+ >= -2147483648\.0 && n_\d+ <= 2147483647\.0\) \{/);
        expect(body).toMatch(/int32_t i_\d+_s = \(int32_t\)i_\d+;/);
        expect(body).toMatch(/i_\d+_s = \(i_\d+_s \+ 1\);/);
        // Handed back as the function holds it when the fast copy ends.
        expect(body).toMatch(/i_\d+ = \(int64_t\)i_\d+_s;/);
    });

    it('gives two regions of one function labels of their own', () => {
        const c = emitModuleC(lowered.fns, ['twoLoops']).source;
        const labels = [...c.matchAll(/(es_deopt\d+):;/g)].map((m) => m[1]);
        expect(new Set(labels).size).toBe(labels.length);
    });
});
