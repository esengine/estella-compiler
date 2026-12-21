// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    collections.test.ts — Sets and Maps in the language layer: every
 *          function of fixtures/collections.ts answers as TypeScript does,
 *          through the interpreter and as C, and nothing is left alive.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lowerModule, uninstallEngine, verifyFn } from '../src/index';
import { differential, type Native } from './differential';
import * as source from './fixtures/collections';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/collections.ts');

describe('Sets and Maps', () => {
    const lowered = lowerModule([FIXTURE]);

    it('every function lowers', () => {
        expect(lowered.diagnostics.map((d) => d.message)).toEqual([]);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('answers as TypeScript does, three ways, and leaks nothing', () => {
        const r = differential(lowered, source as unknown as Native, lowered.exports, { calls: 300, seed: 11 });
        expect(r.build).toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 5)).toEqual([]);
        expect(r.compiled.slice(0, 5)).toEqual([]);
    });

    it('refuses a key that may be undefined, which JS keeps apart from NaN', () => {
        const file = join(mkdtempSync(join(tmpdir(), 'estella-collections-')), 'm.ts');
        writeFileSync(file, `export function missing(xs: number[]): number {
    const s = new Set<number>();
    s.add(xs[5]!);
    return s.size;
}
export function untyped(): number {
    const s = new Set([1 as any]);
    return s.size;
}
`);
        const l = lowerModule([file]);
        const why = Object.fromEntries(l.diagnostics.map((d) => [d.message.split(':')[0], d.message]));
        expect(why.missing).toMatch(/key that may be undefined/);
        expect(why.untyped).toMatch(/its types written/);
    });
});
