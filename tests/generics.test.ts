// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    generics.test.ts — generic functions and classes in the language layer: fixtures/generics.ts run through
 *          a sequence of calls three ways, each call seeing what the ones before it left, nothing left alive.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lowerModule, uninstallEngine, verifyFn } from '../src/index';
import { differential, type Native } from './differential';
import * as source from './fixtures/generics';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/generics.ts');

describe('generic functions and classes', () => {
    const lowered = lowerModule([FIXTURE]);

    it('every function lowers', () => {
        expect(lowered.diagnostics.map((d) => d.message)).toEqual([]);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('compiles one function for each set of types, and refuses one that needs a new one for ever', () => {
        const file = join(mkdtempSync(join(tmpdir(), 'estella-generics-')), 'g.ts');
        writeFileSync(file, 'function id<T>(x: T): T { return x; }\nfunction deeper<T>(x: T, n: number): number { return n <= 0 ? 0 : 1 + deeper([x], n - 1); }\n'
            + 'export function two(n: number): number { return id(n) + id(1) + id("a").length; }\nexport function never(n: number): number { return deeper(n, 3); }\n'
            + 'export function open<T>(x: T): T { return x; }\n');
        const r = lowerModule([file]);
        expect(r.exports).toEqual(['two']);
        expect([...r.fns.keys()].filter((n) => n.startsWith('id'))).toEqual(['id<number>', 'id<string>']);
        expect(r.diagnostics.map((d) => d.message.split(':')[0]).sort()).toEqual(['never', 'open']);
    });

    it('answers as TypeScript does, three ways, and leaks nothing', () => {
        const r = differential(lowered, source as unknown as Native, lowered.exports, { calls: 200, seed: 61, interleave: true });
        expect(r.build).toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 5)).toEqual([]);
        expect(r.compiled.slice(0, 5)).toEqual([]);
    });
});
