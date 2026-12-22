// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    scalars.test.ts — objects no one else holds kept as their fields, and ones read without a count, in the language layer: fixtures/scalars.ts run through
 *          a sequence of calls three ways, each call seeing what the ones before it left, nothing left alive.
 */
import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitModuleC, lowerModule, uninstallEngine, verifyFn } from '../src/index';
import { differential, type Native } from './differential';
import * as source from './fixtures/scalars';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/scalars.ts');

describe('objects no one else holds', () => {
    const lowered = lowerModule([FIXTURE]);

    it('every function lowers', () => {
        expect(lowered.diagnostics.map((d) => d.message)).toEqual([]);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('answers as TypeScript does, three ways, and leaks nothing', () => {
        const r = differential(lowered, source as unknown as Native, lowered.exports, { calls: 400, seed: 113, interleave: true });
        expect(r.build).toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 5)).toEqual([]);
        expect(r.compiled.slice(0, 5)).toEqual([]);
    });

    it('makes no object for them, and counts nothing it only walks', () => {
        const c = emitModuleC(lowered.fns, lowered.exports, lowered.structs).source;
        const body = (name: string): string => { const at = c.indexOf(`es_fn_${name}(`, c.indexOf(`es_fn_${name}(`) + 1); return c.slice(at, c.indexOf('\n}\n', at)); };
        expect(body('moves')).not.toContain('es_new_');
        expect(body('moves')).not.toMatch(/es_fn_(?!moves)/);
        // One pushed is an object, however it was made; what is added to it is not.
        expect(body('kept').match(/es_new_Vec/g)).toHaveLength(3);
        expect(body('sum')).not.toMatch(/retain|release/);
        // A thing its own field still holds is counted no less for a moment.
        expect(body('chain')).toContain('es_obj_moved(');
    });
});
