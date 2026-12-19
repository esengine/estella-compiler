// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    random.test.ts
 * @brief   `Math.random` in compiled code: the engine's generator, its state in
 *          a resource, each draw taken as a statement in order of appearance.
 *
 * @details No comparison with node here, and on purpose: ECMAScript specifies no
 *          sequence, so the interpreted build draws its own. What must agree is
 *          the interpreter and the emitted C, draw for draw, and both with the
 *          engine's own generator.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    AbiMemory, builtinShapes, cSymbol, emitC, engine, findHostCC, inlineSystem, installEngine, lowerProgram,
    packLayout, printSystem, runOnAbi, runSystem, verifySystem,
    type EirSystem, type EirWorld, type Row,
} from '../src/index';
import { fixtureEngine } from './fixtureEngine';
import { build, frameOfC } from './cHarness';

const FIXTURE = resolve(fileURLToPath(new URL('./fixtures/random.ts', import.meta.url)));
const RANDOM = 'fixture:random';
const SEED = 12345;
const CC = findHostCC();
const N = 6;
const FRAMES = 20;
const lowered = lowerProgram([FIXTURE], builtinShapes());

function jitter(): EirSystem {
    const sys = lowered.module.systems.find((s) => s.name === 'FixtureJitter');
    if (!sys) throw new Error(JSON.stringify(lowered.diagnostics));
    expect(verifySystem(sys, lowered.module.comps, lowered.module.fns, lowered.module.structs)).toEqual([]);
    return inlineSystem(sys, lowered.module.fns);
}

function flatWorld(): AbiMemory {
    const mem = new AbiMemory(packLayout(lowered.module.comps), 1 << 16);
    mem.addResource(RANDOM, { state: SEED });
    for (let i = 1; i <= N; i++) mem.addComponent('FixtureDot', i, { x: i, hits: 0 });
    return mem;
}

describe('Math.random in a system', () => {
    it('is a draw from the random resource, taken before the statement, in order', () => {
        const text = printSystem(jitter());
        const draws = [...text.matchAll(/let (%draw\d+) = random\(%random\.state\)/g)].map((m) => m[1]);
        expect(draws).toHaveLength(3);
        // Both draws of the first expression precede it, left one first.
        const first = text.indexOf(draws[0]!), second = text.indexOf(draws[1]!), use = text.indexOf('d.x =');
        expect(first).toBeLessThan(second);
        expect(second).toBeLessThan(use);
        expect(jitter().params.at(-1)!.type).toEqual({ k: 'res', name: RANDOM, mut: true });
    });

    it('draws the engine generator\'s sequence, one number per draw', () => {
        const sys = jitter();
        const dots = new Map<number, Row>([[1, { x: 0, hits: 0 }]]);
        const world: EirWorld = {
            entities: [1], comps: new Map([['FixtureDot', dots]]),
            resources: new Map<string, Row>([[RANDOM, { state: SEED }]]),
        };
        runSystem(sys, world);
        const { next, value } = engine().random!;
        const s1 = next(SEED), s2 = next(s1), s3 = next(s2);
        expect(dots.get(1)!['x']).toBe(0 + (value(s1) - value(s2) * 2));
        expect(dots.get(1)!['hits']).toBe(value(s3) < 0.25 ? 1 : 0);
        expect(world.resources.get(RANDOM)!['state']).toBe(s3);
    });

    it('is refused in a helper, which may not hold state', () => {
        const d = lowered.diagnostics.find((x) => x.system === 'FixtureNoiseHelper');
        expect(d?.message).toMatch(/noise/);
    });

    it('is refused by an engine that gives compiled code no random state', () => {
        const { random: _dropped, ...without } = fixtureEngine;
        installEngine(without);
        try {
            const result = lowerProgram([FIXTURE], builtinShapes());
            expect(result.module.systems.map((s) => s.name)).not.toContain('FixtureJitter');
            expect(result.diagnostics.find((x) => x.system === 'FixtureJitter')?.message).toMatch(/no random state/);
        } finally {
            installEngine(fixtureEngine);
        }
    });
});

describe.skipIf(!CC)('Math.random in the emitted C', () => {
    it('draws what the interpreter draws: the whole image agrees, state included', () => {
        const sys = jitter();
        const layout = packLayout(lowered.module.comps);
        const exe = build(mkdtempSync(join(tmpdir(), 'estella-aot-random-')), emitC(lowered.module, layout, [sys]), cSymbol(sys.name));
        const byInterp = flatWorld();
        const byC = flatWorld();
        for (let f = 0; f < FRAMES; f++) {
            runOnAbi(sys, byInterp, layout, lowered.module.fns);
            frameOfC(exe, byC, sys);
        }
        expect(Buffer.from(byC.buffer).equals(Buffer.from(byInterp.buffer))).toBe(true);
        expect(Buffer.from(byC.buffer).equals(Buffer.from(flatWorld().buffer))).toBe(false);
    });
});
