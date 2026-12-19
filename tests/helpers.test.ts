// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    helpers.test.ts
 * @brief   A system calling a helper of statements: the helper compiled whole,
 *          a C function of its own, and the interpreter and the emitted C
 *          writing the same image frame after frame; helpers calling each other
 *          in a cycle, whichever is written first. A helper whose undefined
 *          throws is refused, with why, and its system stays interpreted.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    AbiMemory, builtinShapes, cSymbol, emitC, findHostCC, inlineSystem, lowerProgram, moduleDeclarations, packLayout, runOnAbi, verifySystem,
    type EirSystem,
} from '../src/index';
import { build, frameOfC } from './cHarness';

const FIXTURE = resolve(fileURLToPath(new URL('./fixtures/helpers.ts', import.meta.url)));
const CC = findHostCC();
const lowered = lowerProgram([FIXTURE], builtinShapes());

function system(name: string): EirSystem {
    const sys = lowered.module.systems.find((s) => s.name === name);
    if (!sys) throw new Error(JSON.stringify(lowered.diagnostics));
    expect(verifySystem(sys, lowered.module.comps, lowered.module.fns, lowered.module.structs)).toEqual([]);
    return inlineSystem(sys, lowered.module.fns);
}

function turn(): EirSystem {
    return system('FixtureTurn');
}

function world(): AbiMemory {
    const mem = new AbiMemory(packLayout(lowered.module.comps), 1 << 16);
    for (let i = 1; i <= 9; i++) mem.addComponent('FixtureBody', i, { angle: i * 2.3 - 9, steps: i * 5, hits: 0 });
    return mem;
}

describe('a helper of statements in a system', () => {
    it('lowers whole, and the system calls it', () => {
        expect(lowered.diagnostics.filter((d) => d.system === 'FixtureTurn')).toEqual([]);
        for (const name of ['wrapAngle', 'collatz', 'spin', 'depth']) expect(lowered.module.fns.has(name), name).toBe(true);
        const source = emitC(lowered.module, packLayout(lowered.module.comps), [turn()]).source;
        expect(source).toMatch(/static double es_fn_wrapAngle\(double a_\d+\);/);
        expect(source).toContain('es_fn_depth(');
    });

    it('holds strings and arrays of numbers, with the language runtime in the unit', () => {
        expect(lowered.diagnostics.filter((d) => d.system === 'FixtureHeapHelper')).toEqual([]);
        const source = emitC(lowered.module, packLayout(lowered.module.comps), [system('FixtureHeapHelper')]);
        expect(source.source).toContain('es_list_push');
        expect(source.source).toContain('ES_EXPORT void es_state_init(void)');
        expect(source.symbols).toEqual(expect.arrayContaining(['es_state_bytes', 'es_state_init', 'emscripten_stack_set_limits']));
        // No helper that holds none: no runtime, no state.
        expect(emitC(lowered.module, packLayout(lowered.module.comps), [turn()]).symbols).not.toContain('es_state_init');
    });

    it('holds what throws, and the system that calls it says it may throw', () => {
        expect(lowered.diagnostics.filter((d) => d.system === 'FixtureThrowHelper')).toEqual([]);
        const sys = system('FixtureThrowHelper');
        const [decl] = moduleDeclarations(lowered.module, [sys]);
        expect(decl!.throws).toBe(true);
        expect(moduleDeclarations(lowered.module, [turn()])[0]!.throws).toBe(false);
        const c = emitC(lowered.module, packLayout(lowered.module.comps), [sys]);
        expect(c.symbols).toEqual(expect.arrayContaining(['es_take_thrown', 'es_thrown_field_id']));
        // The names a throw names are beside the module, which may hold no string of its own.
        expect(c.throwNames).toEqual(expect.arrayContaining(['at', 'length']));
        expect(c.source).toContain('es_unwind:;');
        // A host that links the module in is handed what takes the throw too.
        expect(c.link).toContain('es_aot_register_thrown(es_take_thrown, es_thrown_field_id);');
        expect(emitC(lowered.module, packLayout(lowered.module.comps), [turn()]).link).not.toContain('es_aot_register_thrown');
    });

    it('may call another that calls it back, whichever is written first; the rest is inlined', () => {
        expect(lowered.diagnostics.filter((d) => d.system === 'FixtureCycle')).toEqual([]);
        for (const name of ['evenSteps', 'oddSteps', 'fall', 'rise']) expect(lowered.module.fns.has(name), name).toBe(true);
        // A cycle in the module keeps calls only around it: a helper outside one is substituted.
        const inlined = JSON.stringify(system('FixtureCycle').body);
        expect(inlined).not.toContain('"name":"half"');
        expect(inlined).toContain('"name":"fall"');
        const source = emitC(lowered.module, packLayout(lowered.module.comps), [system('FixtureCycle')]).source;
        expect(source).toMatch(/static int es_fn_oddSteps\(double n_\d+\);/);
    });

    it('is refused where it draws Math.random: only a system holds random state', () => {
        expect(lowered.module.systems.map((s) => s.name)).not.toContain('FixtureDrawHelper');
        expect(lowered.diagnostics.find((x) => x.system === 'FixtureDrawHelper')?.message).toMatch(/jitter.*only a system may draw/);
    });
});

describe.skipIf(!CC)('a helper of statements in the emitted C', () => {
    for (const name of ['FixtureTurn', 'FixtureHeapHelper', 'FixtureCycle']) {
        it(`${name} writes what the interpreter writes: the whole image agrees`, () => {
            const sys = system(name);
            const layout = packLayout(lowered.module.comps);
            const exe = build(mkdtempSync(join(tmpdir(), 'estella-aot-helpers-')), emitC(lowered.module, layout, [sys]), cSymbol(sys.name));
            const byInterp = world();
            const byC = world();
            for (let f = 0; f < 12; f++) {
                runOnAbi(sys, byInterp, layout, lowered.module.fns);
                frameOfC(exe, byC, sys);
            }
            expect(Buffer.from(byC.buffer).equals(Buffer.from(byInterp.buffer))).toBe(true);
            expect(Buffer.from(byC.buffer).equals(Buffer.from(world().buffer))).toBe(false);
        });
    }

    it('FixtureThrowHelper throws where the interpreter throws, the same TypeError, after the same writes', () => {
        const sys = system('FixtureThrowHelper');
        const layout = packLayout(lowered.module.comps);
        for (const how of ['offset', 'pointer'] as const) {
            const c = emitC(lowered.module, layout, [sys], how === 'pointer' ? 8 : 4);
            const exe = build(mkdtempSync(join(tmpdir(), 'estella-aot-throws-')), c, cSymbol(sys.name), how);
            const byInterp = world();
            const byC = world();
            let threw = 0;
            for (let f = 0; f < 12; f++) {
                let said: string | null = null;
                try {
                    runOnAbi(sys, byInterp, layout, lowered.module.fns);
                } catch (e) {
                    if (!(e instanceof TypeError)) throw e;
                    said = e.message;
                }
                const thrown = frameOfC(exe, byC, sys);
                const field = thrown === null ? '' : c.throwNames[thrown.field];
                const fromC = thrown === null ? null : thrown.kind === 1
                    ? `Cannot read properties of undefined (reading '${field}')`
                    : `Cannot set properties of undefined (setting '${field}')`;
                expect(fromC, `${how}, frame ${f}`).toBe(said);
                if (said !== null) threw++;
                // Every row written before the throw, every despawn before it applied: one image.
                expect(Buffer.from(byC.buffer).equals(Buffer.from(byInterp.buffer)), `${how}, frame ${f}`).toBe(true);
            }
            // The premise: some frames throw and some do not.
            expect(threw).toBeGreaterThan(0);
            expect(threw).toBeLessThan(12);
        }
    });
});
