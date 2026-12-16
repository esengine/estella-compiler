// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    ssa.test.ts — buildSsa keeps a function's meaning: its SSA, run by
 *          ssaInterp.ts, answers as the EIR interpreter does, on the fixture
 *          functions and on random programs.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSsa, callFn, lowerModule, printSsa, uninstallEngine, type FnArg, type ModuleLowering, type SsaFn } from '../src/index';
import { codec, isArray } from './differential';
import { generateModule } from './fuzz/generate';
import { runSsa } from './ssaInterp';

uninstallEngine();

const HERE = fileURLToPath(new URL('.', import.meta.url));

function ssaOf(lowered: ModuleLowering): Map<string, SsaFn> {
    return new Map([...lowered.fns].map(([n, f]) => [n, buildSsa(f)]));
}

/** Every exported function, its SSA against the EIR interpreter: the calls that differ. */
function compare(lowered: ModuleLowering, calls: number, seed: number): string[] {
    const ssa = ssaOf(lowered);
    const { tuples, decode, encode } = codec(lowered, { calls, seed });
    const copy = (args: readonly FnArg[]): FnArg[] => args.map((a) => (isArray(a) ? a.slice()
        : typeof a === 'object' ? structuredClone(a) : a));
    const wrong: string[] = [];
    for (const name of lowered.exports) {
        const f = lowered.fns.get(name)!;
        for (const args of tuples(f.params.map((p) => p.type))) {
            const a = copy(args);
            const b = copy(args);
            const want = decode(callFn(lowered.fns, name, a), a);
            const got = decode(runSsa(ssa, name, b) as never, b);
            if (got !== want) wrong.push(`${name}(${encode(args)}) = ${want}, SSA gave ${got}`);
        }
    }
    return wrong;
}

describe('SSA', () => {
    it('reads as a graph with phis where locals meet and pis where branches compare', () => {
        const lowered = lowerModule([resolve(HERE, 'fixtures/functions.ts')]);
        const text = printSsa(buildSsa(lowered.fns.get('clamp')!));
        expect(text).toContain('phi');
        expect(text).toMatch(/pi %\d+ if %\d+ is true/);
    });

    it('answers as the EIR interpreter does on every fixture function', () => {
        const lowered = lowerModule([resolve(HERE, 'fixtures/functions.ts')]);
        expect(compare(lowered, 200, 7).slice(0, 5)).toEqual([]);
    });

    for (const seed of [11, 12, 13]) {
        it(`answers as the EIR interpreter does on random programs, seed ${seed}`, () => {
            const { source } = generateModule(seed, 25);
            const file = join(mkdtempSync(join(tmpdir(), `estella-ssa-${seed}-`)), 'module.ts');
            writeFileSync(file, source);
            expect(compare(lowerModule([file]), 40, seed).slice(0, 5)).toEqual([]);
        }, 300_000);
    }
});
