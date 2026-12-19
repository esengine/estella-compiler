// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    early-return.test.ts
 * @brief   A system's `return` is its one exit: the commands it appended before it
 *          reach the host, and the values it holds are let go of. The C returned
 *          on the spot and lost the despawns appended before an early return.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    AbiMemory, builtinShapes, cSymbol, emitC, findHostCC, inlineSystem, lowerProgram, packLayout, runOnAbi, verifySystem,
} from '../src/index';
import { build, frameOfC, lastLive } from './cHarness';

const FIXTURE = resolve(fileURLToPath(new URL('./fixtures/early-return.ts', import.meta.url)));
const CC = findHostCC();
const lowered = lowerProgram([FIXTURE], builtinShapes());

describe.skipIf(!CC)('a system that returns early, in the emitted C', () => {
    it('hands over what it appended and lets go of what it holds, on either path', () => {
        const found = lowered.module.systems.find((s) => s.name === 'FixtureEarlyReturn');
        if (!found) throw new Error(JSON.stringify(lowered.diagnostics));
        expect(verifySystem(found, lowered.module.comps, lowered.module.fns, lowered.module.structs)).toEqual([]);
        const sys = inlineSystem(found, lowered.module.fns);
        const layout = packLayout(lowered.module.comps);
        const exe = build(mkdtempSync(join(tmpdir(), 'estella-aot-early-return-')), emitC(lowered.module, layout, [sys]), cSymbol(sys.name), 'offset', true);
        const world = (): AbiMemory => {
            const mem = new AbiMemory(layout, 1 << 16);
            mem.addComponent('FixtureLife', 1, { hp: 0, shown: 0 });
            mem.addComponent('FixtureLife', 2, { hp: 2, shown: 0 });
            return mem;
        };
        const byInterp = world();
        const byC = world();
        // The first frame reaps entity 1 and returns early; the next two walk on.
        for (let f = 0; f < 3; f++) {
            runOnAbi(sys, byInterp, layout, lowered.module.fns);
            frameOfC(exe, byC, sys);
            expect(byC.entities).toEqual(byInterp.entities);
            expect(lastLive).toBe(0);
        }
        expect(byInterp.entities).toEqual([2]);
        expect(Buffer.from(byC.buffer).equals(Buffer.from(byInterp.buffer))).toBe(true);
    });
});
