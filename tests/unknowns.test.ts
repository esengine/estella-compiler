// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    unknowns.test.ts — values of any type in the language layer: fixtures/unknowns.ts run through
 *          a sequence of calls three ways, each call seeing what the ones before it left, nothing left alive.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lowerModule, uninstallEngine, verifyFn } from '../src/index';
import { differential, type Native } from './differential';
import * as source from './fixtures/unknowns';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/unknowns.ts');

describe('values of any type', () => {
    const lowered = lowerModule([FIXTURE]);

    it('every function lowers', () => {
        expect(lowered.diagnostics.map((d) => d.message)).toEqual([]);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    /** What is refused of `source`, a module of its own. */
    const refusals = (source: string): string[] => {
        const file = join(mkdtempSync(join(tmpdir(), 'estella-unknowns-')), 'module.ts');
        writeFileSync(file, source);
        return lowerModule([file]).diagnostics.map((d) => d.message);
    };

    it('refuses to say what an unknown is where JS would read another there as that', () => {
        const read = 'interface P { x: number }\nexport function f(v: unknown): number { return (v as P).x; }\n';
        expect(refusals(read)).toEqual([]);
        expect(refusals(`${read}export function g(): number { return f({ y: 1 }); }`)).toEqual([]);
        expect(refusals(`${read}export function g(): number { return f({ x: 1, y: 1 }); }`).join()).toMatch(/f: says an unknown is a obj<P>, where one may be a/);
        expect(refusals(`${read}export function g(t: Record<string, number>): number { return f(t); }`).join()).toMatch(/where one may be a table/);
        expect(refusals('export function f(v: unknown): string { return `${v}`; }').join()).toMatch(/a unknown.* made a string/);
        expect(refusals('export function f(v: unknown): number { return (v as string[]).length; }\nexport function g(xs: number[]): number { return f(xs); }').join()).toMatch(/f64\[\]/);
    });

    it('answers as TypeScript does, three ways, and leaks nothing', () => {
        const r = differential(lowered, source as unknown as Native, lowered.exports, { calls: 200, seed: 67, interleave: true });
        expect(r.build).toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 5)).toEqual([]);
        expect(r.compiled.slice(0, 5)).toEqual([]);
    });
});
