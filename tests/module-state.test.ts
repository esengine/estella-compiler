// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    module-state.test.ts
 * @brief   A module's own `let`s, read and written by a compiled system through
 *          a writable resource, run four ways and compared.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    AbiMemory, builtinShapes, cSymbol, emitC, findHostCC, inlineSystem, lowerProgram, moduleStateOfText,
    packLayout, runOnAbi, runSystem, verifySystem, MODULE_STATE_PREFIX,
    type EirSystem, type EirWorld, type Row,
} from '../src/index';
import { readState, resetState, tickSystem } from './fixtures/module-state';
import { build, frameOfC } from './cHarness';
import type { StubSystem } from './stubs/esengine';

const FIXTURE = resolve(fileURLToPath(new URL('./fixtures/module-state.ts', import.meta.url)));
const RESOURCE = `${MODULE_STATE_PREFIX}module-state.ts`;
const CC = findHostCC();
const FRAMES = 40;
const DT = 1 / 10;
const lowered = lowerProgram([FIXTURE], builtinShapes());

function system(): EirSystem {
    const sys = lowered.module.systems.find((s) => s.name === 'FixtureModuleTicker');
    if (!sys) throw new Error(JSON.stringify(lowered.diagnostics));
    expect(verifySystem(sys, lowered.module.comps, lowered.module.fns, lowered.module.structs)).toEqual([]);
    return inlineSystem(sys, lowered.module.fns);
}

function objectWorld(): EirWorld {
    const tickers = new Map<number, Row>([[1, { n: 0 }], [2, { n: 5 }]]);
    return {
        entities: [1, 2],
        comps: new Map([['FixtureTicker', tickers]]),
        resources: new Map<string, Row>([
            ['Time', { delta: DT, elapsed: 0, frameCount: 0 }],
            [RESOURCE, { timer: 0, spawned: 0, armed: false }],
        ]),
    };
}

function flatWorld(): AbiMemory {
    const mem = new AbiMemory(packLayout(lowered.module.comps), 1 << 16);
    mem.addResource('Time', { delta: DT });
    mem.addResource(RESOURCE, { timer: 0, spawned: 0, armed: false });
    mem.addComponent('FixtureTicker', 1, { n: 0 });
    mem.addComponent('FixtureTicker', 2, { n: 5 });
    return mem;
}

beforeEach(() => resetState());

describe("a module's own lets", () => {
    it('are the shareable bindings, numbers and booleans only, in declaration order', () => {
        const state = moduleStateOfText(FIXTURE, readFileSync(FIXTURE, 'utf8'), dirname(FIXTURE));
        expect(state?.resource).toBe(RESOURCE);
        expect(state?.fields).toEqual([['timer', 'number'], ['spawned', 'number'], ['armed', 'boolean']]);
        expect(lowered.moduleStates.map((m) => [m.resource, m.fields])).toEqual([[state!.resource, state!.fields]]);
    });

    it('join the system as one writable resource', () => {
        const sys = system();
        const last = sys.params[sys.params.length - 1]!;
        expect(last.type).toEqual({ k: 'res', name: RESOURCE, mut: true });
    });

    it('are read and written as node reads and writes them', () => {
        const sys = system();
        const world = objectWorld();
        const node = objectWorld();
        const time = node.resources.get('Time');
        for (let f = 0; f < FRAMES; f++) {
            runSystem(sys, world);
            const rows = node.comps.get('FixtureTicker')!;
            (tickSystem as unknown as StubSystem).fn({
                *[Symbol.iterator]() { for (const e of node.entities) yield [e, rows.get(e)!]; },
            }, time);
        }
        const { label: _label, ...shared } = readState();
        expect(world.resources.get(RESOURCE)).toEqual(shared);
        expect(world.comps.get('FixtureTicker')).toEqual(node.comps.get('FixtureTicker'));
        expect(shared.spawned).toBe(3);
    });

    it('in flat memory: the same bindings the object world ends with', () => {
        const sys = system();
        const layout = packLayout(lowered.module.comps);
        const flat = flatWorld();
        const objects = objectWorld();
        for (let f = 0; f < FRAMES; f++) {
            runOnAbi(sys, flat, layout, lowered.module.fns);
            runSystem(sys, objects);
        }
        const want = objects.resources.get(RESOURCE)! as unknown as Record<string, number | boolean>;
        const leaves = layout.comps.get(RESOURCE)!.leaves;
        const at = (field: string): number => flat.f64[(flat.resourceBase(RESOURCE) + leaves.get(field)!.byteOffset) / 8]!;
        expect(at('timer')).toBe(want['timer']);
        expect(at('spawned')).toBe(3);
        expect(at('armed')).toBe(want['armed'] ? 1 : 0);
    });
});

describe.skipIf(!CC)("a module's own lets in the emitted C", () => {
    it('the whole image agrees with the interpreter', () => {
        const sys = system();
        const layout = packLayout(lowered.module.comps);
        const dir = mkdtempSync(join(tmpdir(), 'estella-aot-module-'));
        const exe = build(dir, emitC(lowered.module, layout, [sys]), cSymbol(sys.name));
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
