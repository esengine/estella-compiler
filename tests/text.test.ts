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
import { emitModuleC, lowerModule, uninstallEngine, verifyFn } from '../src/index';
import { differential, type Native } from './differential';
import * as source from './fixtures/text';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/text.ts');

describe('strings', () => {
    const lowered = lowerModule([FIXTURE]);

    it('every function lowers', () => {
        expect(lowered.diagnostics).toEqual([]);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('answers as TypeScript does, three ways, and leaks nothing', () => {
        const r = differential(lowered, source as unknown as Native, lowered.exports, { calls: 300, seed: 7 });
        expect(r.build).toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 5)).toEqual([]);
        expect(r.compiled.slice(0, 5)).toEqual([]);
    });

    it('keeps every loop that holds a string off threads', () => {
        expect(emitModuleC(lowered.fns, ['lastPick']).source).not.toContain('omp parallel');
    });

    it('writes a number as Number::toString does, digit for digit', () => {
        // Each call of `show` over numbers where the rules turn: 21 digits, 1e-7, ties, subnormals.
        const xs = [0, -0, 1, -1, 0.1, 0.2 + 0.1, 1 / 3, 2 / 3, 100, 1e21, 1e20, 123456789012345680000, 1e-6, 1e-7,
            1.5e-7, 5e-324, 1.7976931348623157e308, 2 ** 53, 2 ** 53 + 2, 4.35, 0.000001, 1234.5678, -0.0000012,
            9.999999999999999e20, 1e300, 1.2345e-300, NaN, Infinity, -Infinity, 25, 1.25e25, 0.5, 3e-5, 123e-20,
            // Ties at the shortest length, where printf's even rounding does not read back.
            2 ** -24, 2 ** -25, 2 ** -60, 2 ** 70, 2 ** -1074 * 3, 9007199254740993, 1.7976931348623157e308 / 3];
        // Every power of two, and a sweep of random doubles: ties hide among them.
        for (let k = -1074; k <= 1023; k += 1) xs.push(2 ** k);
        let seed = 12345;
        for (let k = 0; k < 3000; k++) {
            seed = (Math.imul(seed, 1103515245) + 12345) | 0;
            const buf = new DataView(new ArrayBuffer(8));
            buf.setUint32(0, Math.imul(seed, 2654435761) >>> 0);
            buf.setUint32(4, (seed ^ (seed >>> 7)) >>> 0);
            const v = buf.getFloat64(0);
            if (Number.isFinite(v)) xs.push(v);
        }
        const r = differential(lowered, source as unknown as Native, ['show'], { inputs: xs.map((x) => [x]) });
        expect(r.build).toBeNull();
        expect(r.calls).toBe(xs.length);
        expect(r.compiled).toEqual([]);
    });
});
