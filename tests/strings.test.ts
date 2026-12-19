// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    strings.test.ts
 * @brief   String fields: compared with a literal and assigned one, run four
 *          ways — node over the source, the interpreter over JS objects, the
 *          interpreter over flat memory, and the emitted C — and compared.
 *
 * @details Over JS objects a string is its text; in flat memory it is the
 *          engine's id for it. The differentials are what say the two agree:
 *          an id compared with a literal's id must answer what `===` answers.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    AbiMemory, builtinShapes, cSymbol, emitC, engine, findHostCC, inlineSystem, installEngine, lowerProgram,
    packLayout, runOnAbi, runSystem, verifySystem, STR,
    type EirSystem, type EirWorld, type LowerResult, type Row,
} from '../src/index';
import { bleedSystem, unitSystem } from './fixtures/strings';
import { fixtureEngine } from './fixtureEngine';
import { build, frameOfC } from './cHarness';
import type { StubSystem } from './stubs/esengine';

const FIXTURE = resolve(fileURLToPath(new URL('./fixtures/strings.ts', import.meta.url)));
const OUTSIDE = resolve(fileURLToPath(new URL('./fixtures/strings-outside.ts', import.meta.url)));
const CC = findHostCC();
const N = 16;
const FRAMES = 10;
const KINDS = ['grunt', 'boss', 'scout'];
const STATES = ['idle', 'fight', 'flee', 'hiding'];

const lowered = lowerProgram([FIXTURE], builtinShapes());

function systemOf(result: LowerResult, name: string): EirSystem {
    const sys = result.module.systems.find((s) => s.name === name);
    if (!sys) throw new Error(`no system '${name}': ${JSON.stringify(result.diagnostics)}`);
    expect(verifySystem(sys, result.module.comps, result.module.fns, result.module.structs), name).toEqual([]);
    return inlineSystem(sys, result.module.fns);
}

/** Every combination of kind, state and health, so every branch is taken. */
function unitRow(i: number): { kind: string; speed: number; state: string; hp: number } {
    return {
        kind: KINDS[i % KINDS.length]!,
        speed: 1 + (i % 4),
        state: STATES[i % STATES.length]!,
        hp: (i * 3) % 12,
    };
}

function objectWorld(): EirWorld {
    const units = new Map<number, Row>();
    const entities: number[] = [];
    for (let i = 1; i <= N; i++) {
        entities.push(i);
        units.set(i, unitRow(i) as unknown as Row);
    }
    return {
        entities,
        comps: new Map([['FixtureUnit', units]]),
        resources: new Map<string, Row>([['Time', { delta: 1 / 30, elapsed: 0, frameCount: 0 }]]),
    };
}

function flatWorld(): AbiMemory {
    const mem = new AbiMemory(packLayout(lowered.module.comps), 1 << 16);
    mem.addResource('Time', { delta: 1 / 30 });
    for (let i = 1; i <= N; i++) mem.addComponent('FixtureUnit', i, unitRow(i));
    return mem;
}

/** The real fixture, called the way a world would call it. */
function runNode(world: EirWorld, sys: unknown): void {
    const units = world.comps.get('FixtureUnit')!;
    const query = {
        *[Symbol.iterator]() {
            for (const e of world.entities) yield [e, units.get(e)!];
        },
    };
    (sys as StubSystem).fn(query, world.resources.get('Time'));
}

describe('a string field', () => {
    it('is part of the shape, as a string', () => {
        const unit = lowered.module.comps.get('FixtureUnit')!;
        expect(unit.fields.get('kind')!.type).toEqual(STR);
        expect(unit.fields.get('state')!.type).toEqual(STR);
        expect(unit.fields.get('speed')!.type.k).toBe('f64');
        expect(lowered.diagnostics.filter((d) => d.severity !== 'note')).toEqual([]);
    });

    it('lets a system that never touches it compile', () => {
        systemOf(lowered, 'FixtureBleed');
    });

    it('compared and assigned as a literal: the interpreter says what node says', () => {
        const sys = systemOf(lowered, 'FixtureUnits');
        const byEir = objectWorld();
        const byNode = objectWorld();
        for (let f = 0; f < FRAMES; f++) {
            runSystem(sys, byEir);
            runNode(byNode, unitSystem);
        }
        expect(byEir.comps.get('FixtureUnit')).toEqual(byNode.comps.get('FixtureUnit'));
        expect(byEir.comps.get('FixtureUnit')).not.toEqual(objectWorld().comps.get('FixtureUnit'));
    });

    it('as an id in flat memory: the same strings the object world ends with', () => {
        const sys = systemOf(lowered, 'FixtureUnits');
        const flat = flatWorld();
        const objects = objectWorld();
        for (let f = 0; f < FRAMES; f++) {
            runOnAbi(sys, flat, packLayout(lowered.module.comps), lowered.module.fns);
            runSystem(sys, objects);
        }
        const { id } = engine().strings!;
        for (let i = 1; i <= N; i++) {
            const row = objects.comps.get('FixtureUnit')!.get(i)! as unknown as Record<string, unknown>;
            expect(flat.read('FixtureUnit', i, 'state'), `entity ${i}`).toBe(id(row['state'] as string));
            expect(flat.read('FixtureUnit', i, 'kind'), `entity ${i}`).toBe(id(row['kind'] as string));
            expect(flat.read('FixtureUnit', i, 'hp'), `entity ${i}`).toBe(row['hp']);
        }
    });

    it('names every literal the module holds, and they are in its contract', () => {
        const layout = packLayout(lowered.module.comps);
        const withStrings = emitC(lowered.module, layout, [systemOf(lowered, 'FixtureUnits')]);
        const without = emitC(lowered.module, layout, [systemOf(lowered, 'FixtureBleed')]);
        expect(withStrings.strings).toEqual(['boss', 'fight', 'flee', 'grunt', 'idle']);
        expect(without.strings).toEqual([]);
        expect(withStrings.source).toContain(String(engine().strings!.id('flee')));
        // The same plans with the strings left out must name a different build.
        const bleed = emitC(lowered.module, layout, [systemOf(lowered, 'FixtureBleed')]);
        expect(bleed.handshake.moduleContract).toBe(without.handshake.moduleContract);
        expect(withStrings.handshake.moduleContract).not.toBe(without.handshake.moduleContract);
    });
});

describe.skipIf(!CC)('a string field in the emitted C', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'estella-aot-strings-'));

    for (const name of ['FixtureUnits', 'FixtureBleed']) {
        it(`${name}: the whole image agrees with the interpreter`, () => {
            const sys = systemOf(lowered, name);
            const layout = packLayout(lowered.module.comps);
            const exe = build(join(tmp, name), emitC(lowered.module, layout, [sys]), cSymbol(name));
            const byInterp = flatWorld();
            const byC = flatWorld();
            for (let f = 0; f < FRAMES; f++) {
                runOnAbi(sys, byInterp, layout, lowered.module.fns);
                frameOfC(exe, byC, sys);
            }
            expect(Buffer.from(byC.buffer).equals(Buffer.from(byInterp.buffer))).toBe(true);
            expect(Buffer.from(byC.buffer).equals(Buffer.from(flatWorld().buffer)), 'nothing changed').toBe(false);
        });
    }
});

describe('what compiled code may not do with a string', () => {
    const outside = lowerProgram([OUTSIDE], builtinShapes());
    const refusal = (name: string): string =>
        outside.diagnostics.find((d) => d.system === name)?.message ?? '(compiled)';

    it.each([
        ['StrConcat', /'\+' on a string needs a heap/],
        ['StrAppend', /'\+=' on a string needs a heap/],
        ['StrCopy', /assigned something other than a literal/],
        ['StrTwoFields', /neither is a literal/],
        ['StrOrdered', /'<' on a string needs a heap/],
        ['StrMixed', /compared with something that is not one/],
    ])('%s is refused by name', (name, why) => {
        expect(refusal(name)).toMatch(why);
        expect(outside.module.systems.map((s) => s.name)).not.toContain(name);
    });
});

describe('an engine that stores no strings', () => {
    it('gives a component with a string field no shape, as before', () => {
        const { strings: _dropped, ...without } = fixtureEngine;
        installEngine(without);
        try {
            const result = lowerProgram([FIXTURE], builtinShapes());
            expect(result.module.comps.has('FixtureUnit')).toBe(false);
            expect(result.module.systems).toEqual([]);
        } finally {
            installEngine(fixtureEngine);
        }
    });
});
