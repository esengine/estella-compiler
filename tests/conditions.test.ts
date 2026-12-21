// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    conditions.test.ts — comparisons under `&&`, `||` and `!` (ssa.ts branchOn): every function of
 *          fixtures/conditions.ts answers as TypeScript does, through the interpreter and as C; an index the
 *          comparisons hold inside its array reads it unchecked, one they do not keeps its check, and a counter two
 *          bounds hold is an int32 in its loop.
 */
import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitModuleC, lowerModule, uninstallEngine, verifyFn } from '../src/index';
import { test } from '../src/codegen/ctypes';
import { differential, type Native } from './differential';
import * as source from './fixtures/conditions';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/conditions.ts');

describe('comparisons under && || !', () => {
    const lowered = lowerModule([FIXTURE]);
    const body = (name: string): string => {
        const c = emitModuleC(lowered.fns, [name]).source;
        const from = c.indexOf(`static double es_fn_${name}(`, c.indexOf(';\n', c.indexOf(`static double es_fn_${name}(`)));
        return c.slice(from, c.indexOf('\n}\n', from));
    };

    it('every function lowers', () => {
        expect(lowered.diagnostics).toEqual([]);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('puts one pair of parentheses round a test, as clang asks of `==`', () => {
        const c = emitModuleC(lowered.fns, [...lowered.fns.keys()]).source;
        const tests = [...c.matchAll(/^\s*(?:if|while) \((.*)\) \{$/gm)].map((m) => m[1]!);
        expect(tests.length).toBeGreaterThan(10);
        expect(tests.filter((t) => /^\((?:[^()]|\([^()]*\))*\)$/.test(t))).toEqual([]);
        expect(test('(a) == (b)')).toBe('(a) == (b)');
        expect(test('((a) == (b))')).toBe('(a) == (b)');
        expect(test('(((a == 0.0)))')).toBe('a == 0.0');
    });

    it('answers as TypeScript does, three ways', () => {
        const r = differential(lowered, source as unknown as Native, lowered.exports, { calls: 400, seed: 53 });
        expect(r.build).toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 5)).toEqual([]);
        expect(r.compiled.slice(0, 5)).toEqual([]);
    });

    it('reads unchecked where the comparisons hold the index inside', () => {
        for (const name of ['bothBounds', 'inBox', 'earlyOut', 'notPast', 'chosen', 'guardedValue', 'neither']) {
            const b = body(name);
            expect(b, name).toContain('es_lx_f64(');
            expect(b, name).not.toContain('es_ldk_f64(');
        }
    });

    it('keeps the check where they do not', () => {
        expect(body('oneSide')).toContain('es_ldk_f64(');
    });

    it('holds a counter two bounds hold as an int32 in its loop', () => {
        expect(body('bothBounds')).toMatch(/int32_t i_\d+_s = \(int32_t\)i_\d+;/);
    });
});
