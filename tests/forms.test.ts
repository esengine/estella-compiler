// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    forms.test.ts — ways of writing things that ordinary TypeScript is full of, in the language layer: fixtures/forms.ts
 *          run three ways, and numbers read out of text and written as it held to JS's own over every kind of either.
 */
import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lowerModule, uninstallEngine, verifyFn } from '../src/index';
import { differential, type Native } from './differential';
import * as source from './fixtures/forms';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/forms.ts');
const NATIVE = source as unknown as Native;

describe('common forms', () => {
    const lowered = lowerModule([FIXTURE]);
    const held = (names: readonly string[], inputs: readonly (readonly unknown[])[]): void => {
        const r = differential(lowered, NATIVE, names, { inputs: inputs as never });
        expect([r.build, r.run]).toEqual([null, null]);
        expect([...r.interpreted, ...r.compiled].slice(0, 5)).toEqual([]);
    };

    it('every function lowers', () => {
        expect(lowered.diagnostics.map((d) => d.message)).toEqual([]);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('answers as TypeScript does, three ways, and leaks nothing', () => {
        // A length any number may be is not one to try them all with.
        const r = differential(lowered, NATIVE, lowered.exports.filter((n) => n !== 'sizedArray' && n !== 'cutTo'), { calls: 120, seed: 41, interleave: true });
        expect([r.build, r.run]).toEqual([null, null]);
        // One puts a hole of an array where the types say a number is, and throws where JS holds undefined.
        const guarded = [...lowered.guarded].sort();
        expect(guarded).toEqual(['laterInLoop']);
        const real = (xs: readonly string[]): string[] => xs.filter((x) => !(x.includes('gave throw') && guarded.some((n) => x.startsWith(`${n}(`)))).slice(0, 5);
        expect(real(r.interpreted)).toEqual([]);
        expect(real(r.compiled)).toEqual([]);
    });

    it('reads numbers out of text as JS does', () => {
        const pieces = ['0', '-0', '+7', '1.', '.5', '-.5e3', '1e', '1e+', '1E-7', '1.5.2', '12px', '- 1', '--1', '', ' ', '\t 42 \n', '\u00a03\ufeff', 'Infinity', '-Infinity', '+Infinityx', 'infinity', 'NaN', 'null',
            '0x1F', '0XfF', '-0x10', '0x', '0xg', '0b101', '0b102', '0o17', '0o8', '0x1p3', '1_000', '१', 'e5', '.', '+', '-', '.e1', '1e400', '-1e400', '1e-400', '0e999999999999999', '1e99999999999999999999',
            '9007199254740993', '9007199254740992.99999', '9007199254740993.0000000000000000000000000000001', '0x20000000000001', '0x20000000000003', '0x1000000000000081', '2.4703282292062327e-324',
            '2.4703282292062328e-324', '4.9e-324', '2.2250738585072011e-308', '2.2250738585072014e-308', '1.7976931348623157e308', '1.7976931348623158e308', '1.7976931348623159e308', '179769313486231580793e289',
            '8.98846567431158e307', '123456789012345678901234567890', '0.1', '0.30000000000000004', '1e23', '8.5e22', '5e-324', '3e-324', '2e-324', 'z', 'ZZ', '7fffffffffffffff', '123abc', '\ud83d\ude001'];
        let state = 99991;
        const next = (n: number): number => { state = (state * 48271) % 2147483647; return state % n; };
        const bits = new Uint32Array(2), as = new Float64Array(bits.buffer);
        for (let i = 0; i < 1500; i++) {
            bits[0] = next(2 ** 31) * 2 + next(2); bits[1] = next(2 ** 31) * 2 + next(2);
            const x = as[0]!;
            pieces.push(String(x), x.toPrecision(1 + next(21)), x.toExponential(next(30)));
            // Halfway between two doubles, and next to it.
            if (i % 10 === 0 && Number.isFinite(x) && Math.abs(x) > 1 && Math.abs(x) < 1e60) {
                const whole = BigInt(Math.trunc(x)), step = 1n << BigInt(Math.max(0, Math.floor(Math.log2(Math.abs(x))) - 53));
                for (const d of [0n, 1n, -1n]) pieces.push(String(whole + step + d), `0x${(whole < 0n ? -whole : whole) + step + d}`);
            }
            pieces.push(Array.from({ length: 1 + next(40) }, () => '0123456789'[next(10)]).join('') + (next(2) ? `.${next(1e6)}` : '') + (next(3) ? '' : `e${next(700) - 350}`));
        }
        pieces.push(`${'1'.repeat(900)}e-890`, `0.${'0'.repeat(400)}12345e399`, `1${'0'.repeat(700)}e-700`, `5${'0'.repeat(850)}1e-850`, `4503599627370496.5${'0'.repeat(900)}`, `4503599627370496.5${'0'.repeat(900)}1`, `0.${'9'.repeat(1200)}`);
        held(['read', 'readFloat', 'readInt'], pieces.map((s) => [s]));
        held(['readBase'], pieces.slice(0, 900).flatMap((s, i) => [[s, 2 + (i % 35)], [s, [0, 16, 1, 37, NaN, -5, 2 ** 32 + 16, 36.9, 32, 8][i % 10]!]]));
    });

    it('writes numbers with so many digits, and in any radix, as JS does', () => {
        const xs = [0, -0, 0.5, 1.5, 2.5, -2.5, 1.005, 1.45, 0.000001, -0.0000001, 1e21, 999999999999999900000, 123.456, 0.1 + 0.2, 5e-324, Number.MAX_VALUE, Infinity, NaN, 2 ** 53, 2 ** 60, 1e300, 1 / 3];
        let state = 4242;
        const next = (n: number): number => { state = (state * 48271) % 2147483647; return state % n; };
        const bits = new Uint32Array(2), as = new Float64Array(bits.buffer);
        for (let i = 0; i < 1200; i++) {
            bits[0] = next(2 ** 31) * 2 + next(2); bits[1] = next(2 ** 31) * 2 + next(2);
            xs.push(as[0]!, next(1e9) / 1000, (next(1e9) - 5e8) * 2 ** (next(60) - 20));
        }
        held(['fixed', 'based', 'shown'], xs.map((x) => [x]));
        held(['fixedAt', 'basedAt'], xs.map((x, i) => [x, i % 2 ? 2 + (i % 35) : i % 101 + 2 > 36 ? 3 : i % 101 + 2]));
        held(['fixedAt'], xs.map((x, i) => [x, i % 101]));
    });

    it('throws a RangeError for what is no length, no number of digits and no radix', () => {
        const none = [-1, 1.5, NaN, 2 ** 32, Infinity, -Infinity];
        held(['sizedArray'], [0, -0, 1, 40, ...none].map((n) => [n]));
        held(['cutTo'], [0, 2, 9, ...none].map((n) => [[1, 2, 3], n]));
        const ds = [0, 1, 7.9, 20, 100, -0.5, NaN, -1, 101, Infinity, -Infinity];
        held(['fixedAt'], [0, -0, 1.005, -2.5, 1e21, 123.456, NaN, 5e-324].flatMap((x) => ds.map((d) => [x, d])));
        held(['basedAt'], [0, -0, 255, -0.1, 1e300, NaN, -Infinity].flatMap((x) => [2, 10, 16.9, 36, 37, 1, 0, NaN, -3].map((r) => [x, r])));
    });
});
