// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    order.test.ts — every function of fixtures/order.ts answers as
 *          TypeScript does, three ways: operands, arguments, an object's
 *          fields, a store's index and value, and strings made in a branch,
 *          each taken in JS's order and only when JS takes it.
 */
import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lowerModule, uninstallEngine, verifyFn } from '../src/index';
import { differential, type Native } from './differential';
import * as source from './fixtures/order';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/order.ts');

describe('evaluation order', () => {
    const lowered = lowerModule([FIXTURE]);

    it('every function lowers', () => {
        expect(lowered.diagnostics).toEqual([]);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('takes operands in JS order where they write what the others read', () => {
        const r = differential(lowered, source as unknown as Native, lowered.exports, { calls: 200, seed: 3 });
        expect(r.build).toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 3)).toEqual([]);
        expect(r.compiled.slice(0, 3)).toEqual([]);
    });
});
