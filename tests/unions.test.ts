// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    unions.test.ts — unions in the language layer: fixtures/unions.ts run through
 *          a sequence of calls three ways, each call seeing what the ones before it left, nothing left alive.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lowerModule, uninstallEngine, verifyFn } from '../src/index';
import { differential, type Native } from './differential';
import * as source from './fixtures/unions';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/unions.ts');

describe('unions', () => {
    const lowered = lowerModule([FIXTURE]);

    it('every function lowers', () => {
        expect(lowered.diagnostics.map((d) => d.message)).toEqual([]);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('answers as TypeScript does, three ways, and leaks nothing', () => {
        const r = differential(lowered, source as unknown as Native, lowered.exports, { calls: 200, seed: 43, interleave: true });
        expect(r.build).toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 5)).toEqual([]);
        expect(r.compiled.slice(0, 5)).toEqual([]);
    });

    /** `source` as a module of its own: lowered, and what was refused of it. */
    const moduleOf = (source: string): { lowered: ReturnType<typeof lowerModule>; why: string[] } => {
        const file = join(mkdtempSync(join(tmpdir(), 'estella-unions-')), 'module.ts');
        writeFileSync(file, source);
        const own = lowerModule([file]);
        return { lowered: own, why: own.diagnostics.map((d) => d.message) };
    };

    it('compiles in a module that holds nothing else', () => {
        const { lowered: own, why } = moduleOf('export function f(v: number | string): number { return typeof v === \'string\' ? v.length : v; }');
        expect(why).toEqual([]);
        const r = differential(own, { f: (v: unknown) => (typeof v === 'string' ? v.length : v) } as unknown as Native, ['f'], { calls: 50, seed: 3 });
        expect([r.build, r.run, r.interpreted, r.compiled]).toEqual([null, null, [], []]);
    });

    it('refuses to take one of several types for one of them on the word of a cast', () => {
        const shapes = 'type A = { k: 1; a: number }; type B = { k: 2; b: string };\n';
        expect(moduleOf(`${shapes}export function f(v: A | B): number { return (v as A).a; }`).why.join()).toMatch(/without a test that it is that one/);
        expect(moduleOf('export function f(v: number | string): number { return v as number; }').why.join()).toMatch(/'as' turns/);
        expect(moduleOf(`${shapes}export function f(v: A | B): number { return v.k === 1 ? (v as A).a : 0; }`).why).toEqual([]);
    });
});
