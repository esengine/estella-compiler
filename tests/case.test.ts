// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    case.test.ts — toUpperCase and toLowerCase, three ways: every letter that has another case, the ones that
 *          become several, a last sigma among all that decides it, lone surrogates; and the tables the C has
 *          (runtime/case_tables.h) are what a JS of their Unicode version gives.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lowerModule, uninstallEngine, verifyFn, type FnArg } from '../src/index';
import { differential, type Native } from './differential';
import * as source from './fixtures/case';
// @ts-expect-error a plain script, without types
import { tables } from '../tools/gen-case.mjs';

uninstallEngine();

const HERE = fileURLToPath(new URL('.', import.meta.url));
const FIXTURE = resolve(HERE, 'fixtures/case.ts');
const made = readFileSync(resolve(HERE, '../runtime/case_tables.h'), 'utf8').replace(/\r\n/g, '\n');
/** Whether this JS knows the letters the tables were made of: another Unicode version has more, or fewer. */
const KNOWN = /\(Unicode ([\d.]+)\)/.exec(made)![1] === process.versions.unicode;

describe('the other case', () => {
    const lowered = lowerModule([FIXTURE]);
    const run = (names: readonly string[], inputs?: readonly (readonly FnArg[])[]): void => {
        const r = differential(lowered, source as unknown as Native, names, inputs ? { inputs } : { calls: 300, seed: 5 });
        expect([r.build, r.run]).toEqual([null, null]);
        expect([...r.interpreted, ...r.compiled].slice(0, 5)).toEqual([]);
    };

    it('every function lowers', () => {
        expect(lowered.diagnostics.map((d) => d.message)).toEqual([]);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('answers as TypeScript does, three ways, and leaks nothing', () => run(lowered.exports));

    it.skipIf(!KNOWN)('has the tables this JS gives', () => {
        expect((tables as () => string)() === made, 'run node tools/gen-case.mjs').toBe(true);
    });

    it('takes every letter there is, and what stands beside it', () => {
        // Where this JS is of another version, only what no version since has changed.
        const upTo = KNOWN ? 0x20000 : 0x250;
        const all: string[] = [];
        let some = '';
        for (let c = 0; c < upTo; c++) {
            if (c >= 0xd800 && c < 0xe000) continue;
            const s = String.fromCodePoint(c);
            if (s.toUpperCase() === s && s.toLowerCase() === s && c % 97 !== 0) continue;
            some += s;
            if (some.length > 60) { all.push(some); some = ''; }
        }
        // Every ASCII unit at every place of the four taken at once, and one past them there.
        for (let c = 0; c < 130; c++) for (const by of ['', 'a', 'aZ', '@[`{']) all.push(`${by}${String.fromCharCode(c)}zA9${by}`);
        all.push(some, '\u00df\u0149\ufb03\u1f80\u0130i\u0307I\u0131', '\u{20000}a\u{10ffff}B');
        run(['upper', 'lower', 'both'], all.map((s) => [s]));
    });

    it('ends a word with the sigma that ends one', () => {
        const parts = ['\u03a3', 'a', '1', '.', '\u0301', '\u{1d400}', '\ud800', '\u02b0', '\u{e0001}'];
        const all: string[] = [];
        const grow = (s: string, left: number): void => { if (s.includes('\u03a3')) all.push(s); if (left > 0) for (const p of parts) grow(s + p, left - 1); };
        grow('', 4);
        run(['lower'], all.map((s) => [s]));
    });
});
