// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    words.test.ts — arrays of strings in the language layer: every
 *          function of fixtures/words.ts answers as TypeScript does, through
 *          the interpreter and as C, an element that is not there joining as
 *          "undefined", comparing as itself and throwing for its methods, with
 *          nothing left alive.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitModuleC, lowerModule, uninstallEngine, verifyFn } from '../src/index';
import { differential, type Native } from './differential';
import * as source from './fixtures/words';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/words.ts');

describe('arrays of strings', () => {
    const lowered = lowerModule([FIXTURE]);

    it('every function lowers', () => {
        expect(lowered.diagnostics.map((d) => d.message)).toEqual([]);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('answers as TypeScript does, three ways, and leaks nothing', () => {
        const r = differential(lowered, source as unknown as Native, lowered.exports, { calls: 300, seed: 7 });
        expect(r.build).toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 5)).toEqual([]);
        expect(r.compiled.slice(0, 5)).toEqual([]);
    });

    it('runs no loop on threads that calls a function which may throw', () => {
        expect(emitModuleC(lowered.fns, ['headsInLoop'], lowered.structs).source).not.toContain('omp parallel');
    });

    it('tests a string for undefined only in a module with arrays of strings', () => {
        expect(emitModuleC(lowered.fns, ['lengths'], lowered.structs).source).toContain('== ES_STR_UNDEF ?');
        const text = lowerModule([resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/text.ts')]);
        expect(emitModuleC(text.fns, text.exports, text.structs).source).not.toContain('== ES_STR_UNDEF ?');
    });

    it('refuses a + that JS may add as numbers: a string that may be undefined against no string', () => {
        const file = join(mkdtempSync(join(tmpdir(), 'estella-words-')), 'm.ts');
        writeFileSync(file, `export function numberFirst(ws: string[], n: number): string { return n + ws[0]!; }
export function twoElements(ws: string[]): string { return ws[0]! + ws[1]!; }
export function viaLocal(ws: string[]): string { let s = ws[0]!; s += 1; return s; }
export function literal(ws: string[]): string { return 'a' + ws[0]!; }
export function param(ws: string[], sep: string): string { return sep + ws[0]! + 1; }
export function template(ws: string[], n: number): string { return \`\${n}\${ws[0]}\`; }
`);
        const l = lowerModule([file]);
        const why = Object.fromEntries(l.diagnostics.map((d) => [d.message.split(':')[0], d.message]));
        expect(Object.keys(why).sort()).toEqual(['numberFirst', 'twoElements', 'viaLocal']);
        expect(why.numberFirst).toMatch(/adds them as numbers/);
        expect(l.exports).toEqual(expect.arrayContaining(['literal', 'param', 'template']));
    });
});
