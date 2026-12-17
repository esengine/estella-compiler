// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    defined.test.ts — values known not to be undefined: every function of fixtures/defined.ts answers as
 *          TypeScript does, three ways, undefined elements and all; and the C checks an object once per statement
 *          that first reads it, never relying on an order C does not keep.
 */
import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitModuleC, lowerModule, uninstallEngine, verifyFn } from '../src/index';
import { differential, type Native } from './differential';
import * as source from './fixtures/defined';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/defined.ts');

describe('values known not to be undefined', () => {
    const lowered = lowerModule([FIXTURE]);
    const body = (name: string): string => {
        const c = emitModuleC(lowered.fns, [name], lowered.structs).source;
        const i = c.search(new RegExp(`^static [^\\n]*es_fn_${name}\\([^;]*\\{$`, 'm'));
        return c.slice(i, c.indexOf('\n}\n', i));
    };
    const checks = (c: string): number => (c.match(/== \(void \*\)ES_UNDEF/g) ?? []).length;

    it('every function lowers', () => {
        expect(lowered.diagnostics).toEqual([]);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('answers as TypeScript does, three ways', () => {
        const r = differential(lowered, source as unknown as Native, lowered.exports, { calls: 500, seed: 41 });
        expect(r.build).toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 5)).toEqual([]);
        expect(r.compiled.slice(0, 5)).toEqual([]);
    });

    it('checks each field of one call, and an object once across statements', () => {
        expect(checks(body('inOneCall'))).toBe(2);
        expect(checks(body('statements'))).toBe(1);
        expect(checks(body('behindAnd'))).toBe(2);
        expect(checks(body('reassigned'))).toBe(2);
    });
});
