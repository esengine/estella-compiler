// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    fuzz.test.ts — random programs (fuzz/generate.ts), each function run
 *          as JavaScript, through the interpreter and as C, every answer
 *          compared bit for bit. A failure prints the seed and the module it
 *          wrote; `ESTELLA_FUZZ_SEED=<seed>` reproduces it.
 *          ESTELLA_FUZZ_ROUNDS, _PROGRAMS and _CALLS run more of it.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { lowerModule, uninstallEngine, verifyFn } from '../src/index';
import { differential, type Native } from './differential';
import { generateModule } from './fuzz/generate';

uninstallEngine();

const env = (name: string, fallback: number): number => Number(process.env[name] ?? fallback);
const FIRST = env('ESTELLA_FUZZ_SEED', 1);
// Nearly all a round costs is its one C build, most of that the same for a few functions as for many: few rounds of
// many functions test the most.
const ROUNDS = env('ESTELLA_FUZZ_ROUNDS', 1);
const PROGRAMS = env('ESTELLA_FUZZ_PROGRAMS', 200);
const CALLS = env('ESTELLA_FUZZ_CALLS', 40);

/** The source of one generated function, to show beside a failure. */
function sourceOf(module: string, name: string): string {
    const at = module.indexOf(`export function ${name}(`);
    return at < 0 ? '' : module.slice(at, module.indexOf('\n}\n', at) + 2);
}

describe('random programs', () => {
    for (let round = 0; round < ROUNDS; round++) {
        const seed = FIRST + round;
        it(`seed ${seed}: every function lowers, and answers the same three ways`, async () => {
            const { source, names } = generateModule(seed, PROGRAMS);
            const dir = mkdtempSync(join(tmpdir(), `estella-fuzz-${seed}-`));
            const file = join(dir, 'module.ts');
            writeFileSync(file, source);
            const where = `seed ${seed}, module ${file}`;

            const lowered = lowerModule([file]);
            // The layer refuses these on purpose; the functions are left to JS.
            const KNOWN = [/may both be a read from outside an array/, /a value that may be a read from outside an array/, /undefined and NaN are one value here/, /JS then adds them as numbers/,
                /cannot be lowered: (compares two values|gives a string operation|adds a string that may be undefined|.*undefined and NaN are one value here)/];
            const refused = lowered.diagnostics.filter((d) => !KNOWN.some((k) => k.test(d.message)))
                .map((d) => `${d.message}\n${sourceOf(source, d.message.split(':')[0]!)}`);
            expect(refused.slice(0, 3), `${where}: the generator wrote only what the layer covers`).toEqual([]);
            // A refused function leaves out the ones calling it as well.
            // One that throws where JS stores an undefined answers as JS does only where it does not.
            const unsure = new Set(lowered.guarded);
            for (let more = true; more;) {
                more = false;
                for (const f of lowered.fns.values()) if (!unsure.has(f.name) && [...unsure].some((u) => JSON.stringify(f.body).includes(`"name":"${u}"`))) { unsure.add(f.name); more = true; }
            }
            names.splice(0, names.length, ...names.filter((n) => lowered.exports.includes(n) && !unsure.has(n)));
            for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), `${where}: ${f.name}`).toEqual([]);

            const js = join(dir, 'module.mjs');
            writeFileSync(js, ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText);
            const native = (await import(pathToFileURL(js).href)) as Native;

            const r = differential(lowered, native, names, { calls: CALLS, seed });
            expect(r.build, `${where}: the generated C must compile without a warning`).toBeNull();
            expect(r.run, where).toBeNull();
            const show = (lines: readonly string[]): string[] => lines.slice(0, 3)
                .map((l) => `${l}\n${sourceOf(source, l.slice(0, l.indexOf('(')))}`);
            expect(show(r.interpreted), `${where}: the interpreter`).toEqual([]);
            expect(show(r.compiled), `${where}: the C`).toEqual([]);
        }, 600_000);
    }
});
