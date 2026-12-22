// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    recursion.test.ts — functions calling each other in a cycle (fixtures/recursion.ts): each lowers against
 *          the others' signatures in any order, answers as TypeScript does three ways, and a cycle with a member
 *          outside the subset is left out whole, with its callers, each saying why.
 */
import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lowerModule, uninstallEngine, verifyFn } from '../src/index';
import { differential, type Native } from './differential';
import * as source from './fixtures/recursion';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/recursion.ts');

describe('functions calling each other', () => {
    const lowered = lowerModule([FIXTURE]);

    it('lower, whichever is written first', () => {
        expect(lowered.exports).toEqual(['isEven', 'isOdd', 'cycle', 'spell', 'walk']);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('leave out a cycle one member of which is outside the subset, and its callers, saying why', () => {
        const why = new Map(lowered.refused.map((r) => [r.name, r.why]));
        expect([...why.keys()].sort()).toEqual(['callsQuiet', 'loud', 'quiet']);
        expect(why.get('loud')).toMatch(/toLocaleUpperCase/);
        expect(why.get('quiet')).toMatch(/^'loud' cannot be lowered: .*toLocaleUpperCase/);
        expect(why.get('callsQuiet')).toMatch(/^'quiet' cannot be lowered/);
    });

    it('answer as TypeScript does, three ways, and leak nothing', () => {
        const r = differential(lowered, source as unknown as Native, lowered.exports, { calls: 300, seed: 71 });
        expect(r.build).toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 5)).toEqual([]);
        expect(r.compiled.slice(0, 5)).toEqual([]);
    });
});
