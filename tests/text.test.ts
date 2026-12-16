// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    text.test.ts — strings in the language layer: every function of
 *          fixtures/text.ts answers as TypeScript does, through the
 *          interpreter and as C, by code unit (lone surrogates included), with
 *          no string left alive at the end; and Number::toString to the
 *          character over the numbers it is hardest on.
 */
import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lowerModule, uninstallEngine } from '../src/index';
import { differential, type Native } from './differential';
import * as source from './fixtures/text';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/text.ts');

describe('strings', () => {
    const lowered = lowerModule([FIXTURE]);

    it('every function lowers', () => {
        expect(lowered.refused).toEqual([]);
    });

    it('answers as TypeScript does, three ways, and leaks nothing', () => {
        const r = differential(lowered, source as unknown as Native, lowered.exports, { calls: 300, seed: 7 });
        expect(r.build).toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 5)).toEqual([]);
        expect(r.compiled.slice(0, 5)).toEqual([]);
    });

    it('writes a number as Number::toString does, digit for digit', () => {
        // Each call of `show` over numbers where the rules turn: 21 digits, 1e-7, ties, subnormals.
        const xs = [0, -0, 1, -1, 0.1, 0.2 + 0.1, 1 / 3, 2 / 3, 100, 1e21, 1e20, 123456789012345680000, 1e-6, 1e-7,
            1.5e-7, 5e-324, 1.7976931348623157e308, 2 ** 53, 2 ** 53 + 2, 4.35, 0.000001, 1234.5678, -0.0000012,
            9.999999999999999e20, 1e300, 1.2345e-300, NaN, Infinity, -Infinity, 25, 1.25e25, 0.5, 3e-5, 123e-20];
        const r = differential(lowered, source as unknown as Native, ['show'], { inputs: xs.map((x) => [x]) });
        expect(r.build).toBeNull();
        expect(r.calls).toBe(xs.length);
        expect(r.compiled).toEqual([]);
    });
});
