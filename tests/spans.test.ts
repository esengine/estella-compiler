// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    spans.test.ts — strings added to in place and parts of strings read where they stand, in the language layer: fixtures/spans.ts run through
 *          a sequence of calls three ways, each call seeing what the ones before it left, nothing left alive.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitModuleC, lowerModule, uninstallEngine, verifyFn } from '../src/index';
import { differential, type Native } from './differential';
import * as source from './fixtures/spans';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/spans.ts');

describe('strings where they stand', () => {
    const lowered = lowerModule([FIXTURE]);

    it('every function lowers', () => {
        expect(lowered.diagnostics.map((d) => d.message)).toEqual([]);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('answers as TypeScript does, three ways, and leaks nothing', () => {
        const r = differential(lowered, source as unknown as Native, lowered.exports, { calls: 120, seed: 97, interleave: true });
        expect(r.build).toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 5)).toEqual([]);
        expect(r.compiled.slice(0, 5)).toEqual([]);
    });

    it('makes no string of what is only read, and adds to one where it is', () => {
        const c = emitModuleC(lowered.fns, lowered.exports, lowered.structs).source;
        const body = (name: string): string => { const at = c.indexOf(`es_fn_${name}(`, c.indexOf(`es_fn_${name}(`) + 1); return c.slice(at, c.indexOf('\n}\n', at)); };
        expect(body('count')).toMatch(/es_span c_\d+ = /);
        expect(body('count')).not.toContain('es_span_str');
        expect(body('words')).toMatch(/es_span x_\d+ = /);
        expect(body('words')).toMatch(/out_\d+ = es_append\(out_\d+, /);
        // Its string let go of while a part of it is still read: that part is a string of its own.
        expect(body('outlives')).not.toMatch(/es_span \w+ = /);
        expect(body('fields')).toMatch(/->s = es_append\(/);
    });

    it('writes a number as String does', () => {
        const dir = mkdtempSync(join(tmpdir(), 'estella-numbers-'));
        const file = join(dir, 'text.ts');
        writeFileSync(file, 'export function text(x: number): string { return `${x}`; }\n');
        const bits = new BigUint64Array(1), as = new Float64Array(bits.buffer);
        const xs: number[] = [0, -0, NaN, Infinity, -Infinity, 1e21, 1e20, 123456789012345680000, 1e-6, 1e-7, 2 ** 53, 2 ** 53 + 2, 4294967296, 5e-324, Number.MAX_VALUE];
        const near = (x: number): void => { as[0] = x; for (const d of [0n, 1n, -1n]) { bits[0] = BigInt.asUintN(64, bits[0]! + d); xs.push(as[0]!); } };
        for (let e = -324; e <= 308; e++) for (const m of [1, 9.5]) near(Number(`${m}e${e}`));
        for (let e = -1074; e <= 1023; e++) near(-(2 ** e));
        let state = 12345n;
        for (let i = 0; i < 12000; i++) {
            state = BigInt.asUintN(64, state * 6364136223846793005n + 1442695040888963407n);
            bits[0] = state ^ (state >> 29n);
            xs.push(as[0]!, Number(state >> 34n) / 10 ** (i % 12));
        }
        const one = lowerModule([file]);
        const r = differential(one, { text: (x: number) => `${x}` } as unknown as Native, ['text'], { inputs: xs.map((x) => [x]) });
        expect([r.build, r.run]).toEqual([null, null]);
        expect([...r.interpreted, ...r.compiled].slice(0, 5)).toEqual([]);
    });
});
