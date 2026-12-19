// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    filters.test.ts
 * @brief   `Query(...).without(X)`: rows the host leaves out, on every road, and
 *          in what the module says it is.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    AbiMemory, builtinShapes, cSymbol, emitC, findHostCC, inlineSystem, lowerProgram, moduleDeclarations, packLayout,
    runOnAbi, runSystem, verifySystem, type EirSystem, type EirWorld, type Row,
} from '../src/index';
import { build, frameOfC } from './cHarness';

const FIXTURE = resolve(fileURLToPath(new URL('./fixtures/filters.ts', import.meta.url)));
const CC = findHostCC();
const lowered = lowerProgram([FIXTURE], builtinShapes());

function system(): EirSystem {
    const sys = lowered.module.systems.find((s) => s.name === 'FixtureDriftFiltered');
    if (!sys) throw new Error(JSON.stringify(lowered.diagnostics));
    expect(verifySystem(sys, lowered.module.comps, lowered.module.fns, lowered.module.structs)).toEqual([]);
    return inlineSystem(sys, lowered.module.fns);
}

/** 1 drifts and is light; 2 is pinned; 3 is heavy, so only the first query has it. */
const START: readonly [number, Row, boolean, boolean][] = [
    [1, { x: 0, speed: 1 }, false, false],
    [2, { x: 0, speed: 2 }, true, false],
    [3, { x: 0, speed: 3 }, false, true],
];

function objectWorld(): EirWorld {
    return {
        entities: START.map(([e]) => e),
        comps: new Map<string, Map<number, Row>>([
            ['FixtureDrift', new Map(START.map(([e, row]) => [e, { ...row }]))],
            ['FixturePinned', new Map(START.filter(([, , pinned]) => pinned).map(([e]) => [e, {}]))],
            ['FixtureHeavy', new Map(START.filter(([, , , heavy]) => heavy).map(([e]) => [e, { mass: 5 }]))],
        ]),
        resources: new Map(),
    };
}

function flatWorld(): AbiMemory {
    const mem = new AbiMemory(packLayout(lowered.module.comps), 1 << 16);
    for (const [e, row, pinned, heavy] of START) {
        mem.addComponent('FixtureDrift', e, row as Record<string, number>);
        if (pinned) mem.addComponent('FixturePinned', e, {});
        if (heavy) mem.addComponent('FixtureHeavy', e, { mass: 5 });
    }
    return mem;
}

describe('a query with .without()', () => {
    it('walks only the rows that lack the components it names', () => {
        const world = objectWorld();
        runSystem(system(), world);
        runSystem(system(), world);
        expect([...world.comps.get('FixtureDrift')!.values()].map((r) => r['x'])).toEqual([202, 0, 6]);
    });

    it('in flat memory, the same rows', () => {
        const sys = system();
        const layout = packLayout(lowered.module.comps);
        const flat = flatWorld();
        runOnAbi(sys, flat, layout, lowered.module.fns);
        runOnAbi(sys, flat, layout, lowered.module.fns);
        expect(START.map(([e]) => flat.read('FixtureDrift', e, 'x'))).toEqual([202, 0, 6]);
    });

    it('says which components its queries exclude, in the manifest and in the contract', () => {
        const sys = system();
        const decl = moduleDeclarations(lowered.module, [sys])[0]!;
        expect(decl.queryWithout).toEqual([['FixturePinned'], ['FixturePinned', 'FixtureHeavy']]);
        const plain = { ...sys, params: sys.params.map((p) => (p.type.k === 'query' ? { ...p, type: { k: 'query' as const, args: p.type.args } } : p)) };
        expect(moduleDeclarations(lowered.module, [plain])[0]!.queryWithout).toBeUndefined();
        const layout = packLayout(lowered.module.comps);
        expect(emitC(lowered.module, layout, [plain]).handshake.moduleContract)
            .not.toBe(emitC(lowered.module, layout, [sys]).handshake.moduleContract);
    });

    it('leaves a filter it does not carry a refusal', () => {
        expect(lowered.module.systems.some((s) => s.name === 'FixtureWithFilter')).toBe(false);
        expect(lowered.diagnostics.find((d) => d.system === 'FixtureWithFilter')?.message).toBe('query filter .with() is not lowered yet');
    });
});

describe.skipIf(!CC)('a query with .without() in the emitted C', () => {
    it('the whole image agrees with the interpreter', () => {
        const sys = system();
        const layout = packLayout(lowered.module.comps);
        const exe = build(mkdtempSync(join(tmpdir(), 'estella-aot-filters-')), emitC(lowered.module, layout, [sys]), cSymbol(sys.name));
        const byInterp = flatWorld();
        const byC = flatWorld();
        for (let f = 0; f < 3; f++) {
            runOnAbi(sys, byInterp, layout, lowered.module.fns);
            frameOfC(exe, byC, sys);
        }
        expect(Buffer.from(byC.buffer).equals(Buffer.from(byInterp.buffer))).toBe(true);
        expect(START.map(([e]) => byC.read('FixtureDrift', e, 'x'))).toEqual([303, 0, 9]);
    });
});
