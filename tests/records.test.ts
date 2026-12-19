// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    records.test.ts — a system's records outgrow the host's buffer and none is lost: the C despawns what the
 *          interpreter despawns, frame for frame, where a host hands over pointers; where one addresses by offset,
 *          which has no address for memory of the module's, the overflow is said rather than dropped.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    AbiMemory, builtinShapes, cSymbol, emitC, findHostCC, inlineSystem, lowerProgram, packLayout, runOnAbi, verifySystem,
} from '../src/index';
import { build, frameOfC } from './cHarness';

const FIXTURE = resolve(fileURLToPath(new URL('./fixtures/records.ts', import.meta.url)));
const CC = findHostCC();
const lowered = lowerProgram([FIXTURE], builtinShapes());
const COUNT = 900;

function system() {
    const sys = lowered.module.systems.find((s) => s.name === 'FixtureCool')!;
    expect(verifySystem(sys, lowered.module.comps, lowered.module.fns, lowered.module.structs)).toEqual([]);
    return inlineSystem(sys, lowered.module.fns);
}

/** Embers cooling in waves: some frames despawn hundreds at once. */
function world(): AbiMemory {
    const mem = new AbiMemory(packLayout(lowered.module.comps), 1 << 20);
    for (let i = 1; i <= COUNT; i++) mem.addComponent('FixtureEmber', i, { heat: 1 + (i % 3) });
    return mem;
}

describe.skipIf(!CC)('records that outgrow the host\'s buffer', () => {
    it('despawn what the interpreter despawns, past the 256 the host holds, frame for frame', () => {
        const sys = system();
        const layout = packLayout(lowered.module.comps);
        const c = emitC(lowered.module, layout, [sys], 8);
        expect(c.symbols).toContain('es_records_free');
        const exe = build(mkdtempSync(join(tmpdir(), 'estella-records-')), c, cSymbol(sys.name), 'pointer');
        const byInterp = world();
        const byC = world();
        expect(byInterp.cmdCap).toBeLessThan(COUNT / 3);
        for (let f = 0; f < 4; f++) {
            runOnAbi(sys, byInterp, layout, lowered.module.fns);
            frameOfC(exe, byC, sys);
            expect(Buffer.from(byC.buffer).equals(Buffer.from(byInterp.buffer)), `frame ${f}`).toBe(true);
        }
        // The premise: every ember cooled and went, in waves of hundreds.
        expect(byInterp.entities.length).toBe(0);
    });

    it('say they overflowed where the host addresses by offset, rather than drop them', () => {
        const sys = system();
        const layout = packLayout(lowered.module.comps);
        const exe = build(mkdtempSync(join(tmpdir(), 'estella-records-off-')), emitC(lowered.module, layout, [sys]), cSymbol(sys.name), 'offset');
        expect(() => frameOfC(exe, world(), sys)).toThrow(/commands counted and .* delivered/);
    });
});
