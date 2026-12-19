// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    module-session.test.ts
 * @brief   A module's `const` object of numbers and booleans, imported by a
 *          system in another file and read by a helper of its own file: one
 *          writable resource whose fields are the members, run four ways.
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
import { banner, resetSession, session, showToast, toast } from './fixtures/module-session';
import { lowerBanner, raiseBanner, sessionSystem } from './fixtures/module-session-systems';
import { build, frameOfC } from './cHarness';
import type { StubSystem } from './stubs/esengine';

const STATE = resolve(fileURLToPath(new URL('./fixtures/module-session.ts', import.meta.url)));
const SYSTEMS = resolve(fileURLToPath(new URL('./fixtures/module-session-systems.ts', import.meta.url)));
const RESOURCE = `${MODULE_STATE_PREFIX}module-session.ts`;
const CC = findHostCC();
const FRAMES = 60;
const DT = 1 / 10;
/** The frame before which the host shows a toast, on every road. */
const TOAST_AT = 17;
/** The frame before which the host raises the banner. */
const BANNER_AT = 31;
const lowered = lowerProgram([STATE, SYSTEMS], builtinShapes());

const INITIAL = {
    'session.paused': false, 'session.fallenFor': 0, 'session.rounds': 0, 'toast.time': 0, 'banner.up': false, 'TUNING.step': 2, 'TUNING.every': 5,
};

function system(): EirSystem {
    const sys = lowered.module.systems.find((s) => s.name === 'FixtureSessionSystem');
    if (!sys) throw new Error(JSON.stringify(lowered.diagnostics));
    expect(verifySystem(sys, lowered.module.comps, lowered.module.fns, lowered.module.structs)).toEqual([]);
    return inlineSystem(sys, lowered.module.fns);
}

function objectWorld(): EirWorld {
    return {
        entities: [1, 2],
        comps: new Map([['FixtureSessionCounter', new Map<number, Row>([[1, { n: 0 }], [2, { n: 1 }]])]]),
        resources: new Map<string, Row>([
            ['Time', { delta: DT, elapsed: 0, frameCount: 0 }],
            [RESOURCE, { ...INITIAL }],
        ]),
    };
}

function flatWorld(): AbiMemory {
    const mem = new AbiMemory(packLayout(lowered.module.comps), 1 << 16);
    mem.addResource('Time', { delta: DT });
    mem.addResource(RESOURCE, { ...INITIAL });
    mem.addComponent('FixtureSessionCounter', 1, { n: 0 });
    mem.addComponent('FixtureSessionCounter', 2, { n: 1 });
    return mem;
}

beforeEach(() => { resetSession(); lowerBanner(); });

describe("a module's const object", () => {
    it('shares its number and boolean members, by path, and keeps the rest on the host', () => {
        const state = moduleStateOfText(STATE, readFileSync(STATE, 'utf8'), dirname(STATE));
        expect(state?.resource).toBe(RESOURCE);
        expect(state?.objects).toEqual(['session', 'toast', 'banner', 'TUNING']);
        expect(state?.fields.map(([f]) => f)).toEqual(Object.keys(INITIAL));
    });

    it('is one writable resource of the system that imports it, a helper of its module reading it too', () => {
        const sys = system();
        expect(sys.params.filter((p) => p.type.k === 'res' && p.type.name === RESOURCE)).toHaveLength(1);
        expect(lowered.module.fns.get('frozen')?.params.map((p) => p.type)).toEqual([{ k: 'res', name: RESOURCE, mut: true }]);
    });

    it('folds an object nothing writes, and reads one the host writes, under any name', () => {
        const text = JSON.stringify(system().body);
        expect(text).not.toContain('TUNING.');
        expect(text).toContain('toast.time');
        expect(text).toContain('banner.up');
    });

    it('is read and written as node reads and writes it', () => {
        const sys = system();
        const world = objectWorld();
        const node = objectWorld();
        const time = node.resources.get('Time');
        for (let f = 0; f < FRAMES; f++) {
            const shared = world.resources.get(RESOURCE) as Record<string, unknown>;
            if (f === TOAST_AT) { showToast(1); shared['toast.time'] = 1; }
            if (f === BANNER_AT) { raiseBanner(); shared['banner.up'] = true; }
            runSystem(sys, world);
            const rows = node.comps.get('FixtureSessionCounter')!;
            (sessionSystem as unknown as StubSystem).fn({
                *[Symbol.iterator]() { for (const e of node.entities) yield [e, rows.get(e)!]; },
            }, time);
        }
        expect(world.resources.get(RESOURCE)).toEqual({
            ...INITIAL,
            'session.paused': session.paused, 'session.fallenFor': session.fallenFor, 'session.rounds': session.rounds,
            'toast.time': toast.time, 'banner.up': banner.up,
        });
        expect(world.comps.get('FixtureSessionCounter')).toEqual(node.comps.get('FixtureSessionCounter'));
        expect(session.rounds).toBeGreaterThan(10);
        expect(session.rounds).toBeLessThan(FRAMES);
        expect(session.restore).toBeNull();
        expect(banner.up).toBe(true);
    });
});

describe.skipIf(!CC)("a module's const object in the emitted C", () => {
    it('the whole image agrees with the interpreter', () => {
        const sys = system();
        const layout = packLayout(lowered.module.comps);
        const dir = mkdtempSync(join(tmpdir(), 'estella-aot-session-'));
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
