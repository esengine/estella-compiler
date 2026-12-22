// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    speed.test.ts — small functions written where they are called and indices as integers, in the language layer: fixtures/speed.ts run through
 *          a sequence of calls three ways, each call seeing what the ones before it left, nothing left alive.
 */
import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitModuleC, lowerModule, uninstallEngine, verifyFn } from '../src/index';
import { differential, type Native } from './differential';
import * as source from './fixtures/speed';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/speed.ts');

describe('what is made faster', () => {
    const lowered = lowerModule([FIXTURE]);

    it('every function lowers', () => {
        expect(lowered.diagnostics.map((d) => d.message)).toEqual([]);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('answers as TypeScript does, three ways, and leaks nothing', () => {
        const r = differential(lowered, source as unknown as Native, lowered.exports, { calls: 400, seed: 83, interleave: true });
        expect(r.build).toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 5)).toEqual([]);
        expect(r.compiled.slice(0, 5)).toEqual([]);
    });

    it('holds an index as an integer all along, checked at the loop\'s entry, and calls no small function', () => {
        const c = emitModuleC(lowered.fns, lowered.exports, lowered.structs).source;
        const body = (name: string): string => { const at = c.indexOf(`es_fn_${name}(`, c.indexOf(`es_fn_${name}(`) + 1); return c.slice(at, c.indexOf('\n}\n', at)); };
        const fast = (name: string): string => { const b = body(name); return b.slice(b.indexOf('es_guard_whole'), b.indexOf('} else {')); };
        expect(fast('flipped')).toMatch(/int64_t from_\d+_s/);
        expect(fast('flipped')).not.toMatch(/double est/);
        expect(fast('boxed')).toMatch(/int64_t row_\d+_s/);
        expect(fast('boxed')).not.toMatch(/double est/);
        // A step and a row's start in the index: tested once, before the inner loop, then no more.
        expect(body('fits')).toMatch(/\[\(2LL \* \w+ \+ 2LL \* \(int64_t\)|\(2LL \* \w+ \+ 2LL/);
        expect(body('rowsOf')).toMatch(/3LL \* \w+ \+ 1LL/);
        for (const small of ['step', 'mix', 'sign']) expect(c).not.toContain(`es_fn_${small}(`);
        expect(body('deeper')).toContain('es_fn_deep(');
    });
});
