// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    objects.test.ts — arrays of objects in the language layer: every
 *          function of fixtures/objects.ts answers as TypeScript does, through
 *          the interpreter and as C, with each object shared as JS shares it
 *          (a call's objects numbered where first seen, so an alias or a copy
 *          shows), a field of undefined throwing, and nothing left alive.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitModuleC, lowerModule, uninstallEngine, verifyFn } from '../src/index';
import { differential, type Native } from './differential';
import * as source from './fixtures/objects';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/objects.ts');

describe('arrays of objects', () => {
    const lowered = lowerModule([FIXTURE]);

    it('every function lowers', () => {
        expect(lowered.diagnostics.map((d) => d.message)).toEqual([]);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('answers as TypeScript does, three ways, and leaks nothing', () => {
        const r = differential(lowered, source as unknown as Native, lowered.exports, { calls: 300, seed: 5 });
        expect(r.build).toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 5)).toEqual([]);
        expect(r.compiled.slice(0, 5)).toEqual([]);
    });

    it('keeps every loop over objects off threads', () => {
        expect(emitModuleC(lowered.fns, ['sumX', 'moveAll'], lowered.structs).source).not.toContain('omp parallel');
    });

    it('refuses a field given undefined, and a shape that holds itself', () => {
        const file = join(mkdtempSync(join(tmpdir(), 'estella-objects-')), 'm.ts');
        writeFileSync(file, `interface P { x: number }
interface Tree { v: number; kids: Tree[] }
export function undefField(ps: P[], xs: number[]): number { ps[0]!.x = xs[5]!; return 0; }
export function undefMade(xs: number[]): P[] { return [{ x: xs[5]! }]; }
export function size(t: Tree): number { return t.kids.length; }
export function keep(ps: P[]): P[] { return ps; }
`);
        const l = lowerModule([file]);
        const why = Object.fromEntries(l.diagnostics.map((d) => [d.message.split(':')[0], d.message]));
        expect(Object.keys(why).sort()).toEqual(['size', 'undefField', 'undefMade']);
        expect(why.undefField).toMatch(/may be undefined in a field/);
        expect(l.exports).toContain('keep');
    });
});
