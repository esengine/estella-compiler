// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    tables.test.ts — objects used as tables in the language layer: fixtures/tables.ts run through
 *          a sequence of calls three ways, each call seeing what the ones before it left, nothing left alive.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lowerModule, uninstallEngine, verifyFn } from '../src/index';
import { differential, type Native } from './differential';
import * as source from './fixtures/tables';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/tables.ts');

describe('objects used as tables', () => {
    const lowered = lowerModule([FIXTURE]);

    it('every function lowers', () => {
        expect(lowered.diagnostics.map((d) => d.message)).toEqual([]);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('answers as TypeScript does, three ways, and leaks nothing', () => {
        const r = differential(lowered, source as unknown as Native, lowered.exports, { calls: 200, seed: 47, interleave: true });
        expect(r.build).toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 5)).toEqual([]);
        expect(r.compiled.slice(0, 5)).toEqual([]);
    });

    it('refuses a type that holds itself through tables or arrays alone, and says why', () => {
        const file = join(mkdtempSync(join(tmpdir(), 'estella-tables-')), 'module.ts');
        writeFileSync(file, `interface Dir { [name: string]: Dir | number }
type Json = string | Json[];
export function dir(d: Dir): number { return typeof d.a === 'number' ? d.a : 0; }
export function json(j: Json): number { return typeof j === 'string' ? j.length : 0; }
export function plain(n: number): number { return n; }`);
        const own = lowerModule([file]);
        expect(own.exports).toEqual(['plain']);
        expect(own.refused.map((r) => r.name).sort()).toEqual(['dir', 'json']);
    });
});
