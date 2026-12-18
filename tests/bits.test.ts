// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    bits.test.ts — numbers computed as integers (reprs.ts): every function of fixtures/bits.ts answers as
 *          TypeScript does, through the interpreter and as C; and the C computes a bitwise operator on its
 *          operands' 32 bits, making a double only where one is wanted.
 */
import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitModuleC, lowerModule, uninstallEngine, verifyFn } from '../src/index';
import { differential, type Native } from './differential';
import * as source from './fixtures/bits';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/bits.ts');

describe('numbers computed as integers', () => {
    const lowered = lowerModule([FIXTURE]);

    it('every function lowers', () => {
        expect(lowered.diagnostics).toEqual([]);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('answers as TypeScript does, three ways', () => {
        const r = differential(lowered, source as unknown as Native, lowered.exports, { calls: 400, seed: 23 });
        expect(r.build).toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 5)).toEqual([]);
        expect(r.compiled.slice(0, 5)).toEqual([]);
    });

    it('takes a bitwise operand of an integer by a cast, and a sum of them in int64', () => {
        const c = emitModuleC(lowered.fns, ['cells']).source;
        const body = c.slice(c.indexOf('static double es_fn_cells('));
        // v's operands are 32-bit integers, its sum an int64, and s a bitwise result: no double between them.
        expect(body).toMatch(/int64_t v_\d+ = 0;/);
        expect(body).toMatch(/es_shr\(\(\(uint32_t\)v_\d+\), 3u\)/);
        expect(body).not.toMatch(/es_u32\(es_i2d/);
    });

    it('holds a 32-bit local in 32 bits, and reads and stores an integer array\'s elements as integers', () => {
        const c = emitModuleC(lowered.fns, ['hashInts']).source;
        const body = c.slice(c.indexOf('static double es_fn_hashInts('));
        expect(body).toMatch(/int32_t h_\d+ = 0;/);
        // The counter is a sum, not a 32-bit result: it stays an int64.
        expect(body).toMatch(/int64_t i_\d+ = 0;/);
        expect(body).toMatch(/\(\(uint32_t\)xs_\d+\[i_\d+\]\)/);
        expect(body).toMatch(/out_\d+\[i_\d+\] = es_wrap_u8\(/);
    });

    it('computes a sum in int32 where the operands\' ranges keep it there, so a bounded counter is an int32', () => {
        const c = emitModuleC(lowered.fns, ['ramp']).source;
        const body = c.slice(c.indexOf('static double es_fn_ramp('));
        expect(body).toMatch(/int32_t i_\d+ = 0;/);
        expect(body).toMatch(/i_\d+ = \(i_\d+ \+ 1\);/);
        expect(body).toMatch(/\(\(double\)i_\d+\)/);
    });
});
