// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    borrow.test.ts — locals that borrow (ownership.ts): every function of fixtures/borrow.ts answers as
 *          TypeScript does, three ways, with nothing left alive and nothing read after it was let go of; and the
 *          analysis lets the locals borrow that nothing threatens, and no other.
 */
import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { borrowedLocals, lowerModule, moduleFacts, uninstallEngine, verifyFn } from '../src/index';
import { moduleEffects } from '../src/effects';
import { differential, type Native } from './differential';
import * as source from './fixtures/borrow';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/borrow.ts');

describe('locals that borrow', () => {
    const lowered = lowerModule([FIXTURE]);
    const facts = moduleFacts(lowered.fns);
    const pure = moduleEffects(lowered.fns).pure;
    const borrowing = (fn: string): string[] => {
        const f = lowered.fns.get(fn)!;
        const ids = borrowedLocals(f, facts.get(fn)!.ssa, (n) => pure.has(n), lowered.structs);
        return f.locals.filter((l) => ids.has(l.id)).map((l) => l.name).sort();
    };

    it('every function lowers', () => {
        expect(lowered.diagnostics).toEqual([]);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('answers as TypeScript does, three ways, and leaks nothing', () => {
        const r = differential(lowered, source as unknown as Native, lowered.exports, { calls: 500, seed: 53 });
        expect(r.build).toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 5)).toEqual([]);
        expect(r.compiled.slice(0, 5)).toEqual([]);
    });

    it('borrows where nothing lets go, and owns where something does', () => {
        expect(borrowing('reads')).toEqual(['a']);
        expect(borrowing('popped')).toEqual([]);
        expect(borrowing('replaced')).toEqual([]);
        expect(borrowing('rewired')).toEqual(['b']);
        // A call that writes may let go of anything: ps and qs may be one array.
        expect(borrowing('calls')).toEqual([]);
        expect(borrowing('popAfter')).toEqual(['a']);
        expect(borrowing('cleared')).toEqual([]);
        expect(borrowing('handed')).toEqual(['a']);
        expect(borrowing('chains')).toEqual(['a', 'b']);
        expect(borrowing('fieldKept')).toEqual(['b']);
    });
});
