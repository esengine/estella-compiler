// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    system-heap.test.ts
 * @brief   A system body on the language layer's heap: what it makes it lets go
 *          of by the end of the call, and it answers as the interpreter does.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    AbiMemory, builtinShapes, cSymbol, emitC, findHostCC, inlineSystem, lowerProgram, packLayout,
    runOnAbi, runSystem, verifySystem, type EirSystem, type EirWorld, type Row,
} from '../src/index';
import { build, frameOfC, lastLive } from './cHarness';

const FIXTURE = resolve(fileURLToPath(new URL('./fixtures/system-heap.ts', import.meta.url)));
const CC = findHostCC();
const FRAMES = 5;
const lowered = lowerProgram([FIXTURE], builtinShapes());
const START: readonly Row[] = [{ x: 0, y: 4, score: 0, flag: false }, { x: 1, y: 2, score: 0, flag: false }, { x: 2, y: 9, score: 0, flag: true }];

function system(): EirSystem {
    const sys = lowered.module.systems.find((s) => s.name === 'FixtureSystemHeap');
    if (!sys) throw new Error(JSON.stringify(lowered.diagnostics));
    expect(verifySystem(sys, lowered.module.comps, lowered.module.fns, lowered.module.structs)).toEqual([]);
    return inlineSystem(sys, lowered.module.fns);
}

function flatWorld(): AbiMemory {
    const mem = new AbiMemory(packLayout(lowered.module.comps), 1 << 16);
    START.forEach((row, i) => mem.addComponent('FixtureProbe', i + 1, row as Record<string, number | boolean>));
    return mem;
}

/** The fixture's body by hand, as JS runs it: the expected rows. */
function byHand(rows: Row[]): void {
    const hits = rows.map((p) => ({ y: p['y'] as number, weight: (p['x'] as number) * (p['y'] as number) }));
    let best = -1;
    hits.forEach((h, i) => { if (best < 0 || h.weight > hits[best]!.weight) best = i; });
    const top = best >= 0 ? hits[best]!.weight : 0;
    rows.forEach((p, i) => {
        const x = p['x'] as number;
        const tag = x > 2 ? `big ${x}` : `n=${x}`;
        const kind = [{ bonus: 10, tag: 'low' }, { bonus: 20, tag: 'high' }][i % 2]!;
        p['score'] = tag.length + top + hits[i]!.y + [1, 2.5, 5][i % 3]! + (kind.tag === 'high' ? kind.bonus : 0);
        if (tag === 'n=1' || tag.startsWith('big')) p['flag'] = !p['flag'];
        p['x'] = x + 1;
    });
}

describe('a system body holding arrays, objects and text', () => {
    it('lowers, its helpers taking and returning them', () => {
        const sys = system();
        expect(sys.locals.some((l) => l.type.k === 'list')).toBe(true);
        expect(lowered.module.fns.get('label')?.ret).toEqual({ k: 'string' });
    });

    it('reads a module constant table as its own copy, made once at the start of the call', () => {
        const sys = system();
        expect(sys.locals.filter((l) => l.name.startsWith('%table_')).map((l) => l.name).sort()).toEqual(['%table_KINDS', '%table_STEPS']);
        expect(sys.body.slice(0, 2).map((s) => s.s)).toEqual(['let', 'let']);
    });

    it('refuses an array some code writes, rather than read its literal', () => {
        expect(lowered.module.systems.some((s) => s.name === 'FixtureSystemLogged')).toBe(false);
        expect(lowered.diagnostics.find((d) => d.system === 'FixtureSystemLogged')?.message).toMatch(/'LOG' is not a value this system declared/);
    });

    it('answers as JS does', () => {
        const world: EirWorld = {
            entities: [1, 2, 3], comps: new Map([['FixtureProbe', new Map(START.map((r, i) => [i + 1, { ...r }]))]]), resources: new Map(),
        };
        const want = START.map((r) => ({ ...r }));
        for (let f = 0; f < FRAMES; f++) { runSystem(system(), world, lowered.module.fns); byHand(want); }
        expect([...world.comps.get('FixtureProbe')!.values()]).toEqual(want);
    });
});

describe.skipIf(!CC)('a system body holding arrays, objects and text, in the emitted C', () => {
    it('agrees with the interpreter, and leaves nothing alive after a call', () => {
        const sys = system();
        const layout = packLayout(lowered.module.comps);
        const exe = build(mkdtempSync(join(tmpdir(), 'estella-aot-system-heap-')), emitC(lowered.module, layout, [sys]), cSymbol(sys.name), 'offset', true);
        const byInterp = flatWorld();
        const byC = flatWorld();
        for (let f = 0; f < FRAMES; f++) {
            runOnAbi(sys, byInterp, layout, lowered.module.fns);
            frameOfC(exe, byC, sys);
            expect(lastLive).toBe(0);
        }
        expect(Buffer.from(byC.buffer).equals(Buffer.from(byInterp.buffer))).toBe(true);
    });
});

describe.skipIf(!CC)('a system body holding a Set and a Map, in the emitted C', () => {
    it('agrees with the interpreter, and leaves nothing alive after a call', () => {
        const found = lowered.module.systems.find((s) => s.name === 'FixtureSystemSets');
        if (!found) throw new Error(JSON.stringify(lowered.diagnostics));
        expect(verifySystem(found, lowered.module.comps, lowered.module.fns, lowered.module.structs)).toEqual([]);
        const sys = inlineSystem(found, lowered.module.fns);
        const layout = packLayout(lowered.module.comps);
        const exe = build(mkdtempSync(join(tmpdir(), 'estella-aot-system-sets-')), emitC(lowered.module, layout, [sys]), cSymbol(sys.name), 'offset', true);
        const byInterp = flatWorld();
        const byC = flatWorld();
        for (let f = 0; f < 3; f++) {
            runOnAbi(sys, byInterp, layout, lowered.module.fns);
            frameOfC(exe, byC, sys);
            expect(lastLive).toBe(0);
        }
        expect(Buffer.from(byC.buffer).equals(Buffer.from(byInterp.buffer))).toBe(true);
        // Entity 3 is flagged; buckets of x 0, 1, 2 hold one row each.
        expect(START.map((_, i) => byC.read('FixtureProbe', i + 1, 'score'))).toEqual([110, 110, 111]);
    });
});
