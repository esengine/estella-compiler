// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    ranges.test.ts — the range analysis never says less than a run does:
 *          every number the SSA interpreter makes, on the fixture functions and
 *          on random programs, lies in the range analyzeRanges gave its value.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    analyzeModule, buildSsa, lowerModule, uninstallEngine,
    type FnArg, type ModuleLowering, type Range, type Ranges, type SsaFn,
} from '../src/index';
import { answerOf, codec, copyArgs } from './differential';
import { generateModule } from './fuzz/generate';
import { runSsa } from './ssaInterp';

uninstallEngine();

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ROUNDS = Number(process.env.ESTELLA_FUZZ_ROUNDS ?? 3);

/** Why `v` is outside `r`, or null when it is inside. */
function outside(v: number, undef: boolean, r: Range): string | null {
    if (undef && !r.undef) return 'an outside read where none was allowed';
    if (Number.isNaN(v)) return r.nan ? null : 'NaN where none was allowed';
    if (v < r.lo || v > r.hi) return `outside [${r.lo}, ${r.hi}]`;
    if (Number.isFinite(v) && !Number.isInteger(v) && !r.frac) return 'a fraction where only whole numbers were allowed';
    if (Object.is(v, -0) && !r.negz) return '-0 where none was allowed';
    return null;
}

/** Every value a run of the exported functions makes that its range does not hold. */
function unsound(lowered: ModuleLowering, calls: number, seed: number): string[] {
    const ssa = new Map<string, SsaFn>([...lowered.fns].map(([n, f]) => [n, buildSsa(f)]));
    const ranges: Map<string, Ranges> = analyzeModule(ssa);
    const { tuples, encode } = codec(lowered, { calls, seed });
    const wrong: string[] = [];
    for (const name of lowered.exports) {
        const f = lowered.fns.get(name)!;
        for (const args of tuples(f.params.map((p) => p.type))) {
            const shown = encode(args, f);
            const copy = copyArgs(args);
            // An array's length as each function sees its array values: they are parameters.
            const lengths = new Map<string, number>();
            // A call that throws (a field of undefined) is checked up to the throw.
            answerOf(() => runSsa(ssa, name, copy, (fn, inst, value, undef) => {
                if (inst.type.k === 'array') lengths.set(`${fn.name}:${inst.id}`, (value as ArrayLike<number>).length);
                if (inst.type.k !== 'f64' || typeof value !== 'number' || wrong.length >= 5) return;
                const r = ranges.get(fn.name)!.of(inst.id);
                let why = outside(value, undef, r);
                for (const bd of r.bounds ?? []) {
                    const len = lengths.get(`${fn.name}:${bd.arr}`);
                    if (!why && len !== undefined && !Number.isNaN(value) && value > len + bd.off) why = `above length + ${bd.off} (${len})`;
                }
                if (why) wrong.push(`${fn.name} %${inst.id} (${inst.op}${'bin' in inst ? ` ${inst.bin}` : ''}${'fn' in inst ? ` ${inst.fn}` : ''}) = ${value}: ${why}; in ${name}(${shown})`);
            }) as never);
        }
    }
    return wrong;
}

describe('range analysis', () => {
    it('holds every value the fixture functions make', () => {
        expect(unsound(lowerModule([resolve(HERE, 'fixtures/functions.ts')]), 200, 3)).toEqual([]);
    });

    for (let k = 0; k < ROUNDS; k++) {
        const seed = 21 + k;
        it(`holds every value random programs make, seed ${seed}`, () => {
            const { source } = generateModule(seed, 25);
            const file = join(mkdtempSync(join(tmpdir(), `estella-ranges-${seed}-`)), 'module.ts');
            writeFileSync(file, source);
            expect(unsound(lowerModule([file]), 40, seed), file).toEqual([]);
        }, 300_000);
    }

    it('knows a counted loop keeps its counter a whole number below the bound', () => {
        const dir = mkdtempSync(join(tmpdir(), 'estella-ranges-'));
        const file = join(dir, 'count.ts');
        writeFileSync(file, 'export function count(a: Float64Array): number {\n'
            + '    let s = 0;\n    for (let i = 0; i < a.length; i++) s += i;\n    return s;\n}\n');
        const lowered = lowerModule([file]);
        const f = buildSsa(lowered.fns.get('count')!);
        const r = analyzeModule(new Map([['count', f]])).get('count')!;
        // The pi of i in the body: from 0, whole, never NaN or -0, below 2^32 - 1.
        const pis = f.values.filter((v) => v.op === 'pi' && (v as { truth: boolean }).truth).map((v) => r.of(v.id));
        // ...and at most a.length - 1: every a[i] in the body is inside the array.
        const arr = f.params[0]!;
        expect(pis).toContainEqual({ lo: 0, hi: 4294967294, frac: false, nan: false, negz: false, undef: false, bounds: [{ arr, off: -1 }] });
    });
});
