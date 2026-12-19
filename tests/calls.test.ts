// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    calls.test.ts
 * @brief   Deferred calls: the template a host replays, and the records the
 *          interpreter and the emitted C both append for it.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    AbiMemory, builtinShapes, cSymbol, emitC, engine, findHostCC, inlineSystem, lowerProgram, packLayout,
    runOnAbi, runSystem, verifySystem, type EirSystem, type EirWorld, type Row,
} from '../src/index';
import { build, frameOfC } from './cHarness';

const FIXTURE = resolve(fileURLToPath(new URL('./fixtures/calls.ts', import.meta.url)));
const CC = findHostCC();
const lowered = lowerProgram([FIXTURE], builtinShapes());

function system(): EirSystem {
    const sys = lowered.module.systems.find((s) => s.name === 'FixtureCalls');
    if (!sys) throw new Error(JSON.stringify(lowered.diagnostics));
    expect(verifySystem(sys, lowered.module.comps, lowered.module.fns, lowered.module.structs)).toEqual([]);
    return inlineSystem(sys, lowered.module.fns);
}

describe('a call on a service resource or on Commands', () => {
    it('is a template the host replays, with the run-time values as slots', () => {
        const c = emitC(lowered.module, packLayout(lowered.module.comps), [system()]);
        expect(c.calls).toEqual([
            {
                name: 'call:0', receiver: { kind: 'resource', name: 'FixtureTweens' },
                chain: [{ method: 'to', args: [
                    { k: 'slot', index: 0 }, { k: 'value', value: 3 }, { k: 'slot', index: 1 },
                    { k: 'object', entries: [
                        ['easing', { k: 'value', value: 4 }], ['loop', { k: 'slot', index: 2 }],
                        ['label', { k: 'value', value: 'pop' }],
                    ] },
                ] }],
                slots: ['number', 'number', 'boolean'],
            },
            {
                name: 'call:1', receiver: { kind: 'commands' },
                chain: [
                    { method: 'spawn', args: [] },
                    { method: 'insert', args: [{ k: 'component', name: 'Transform' }, { k: 'object', entries: [
                        ['position', { k: 'object', entries: [
                            ['x', { k: 'slot', index: 0 }], ['y', { k: 'value', value: 0 }], ['z', { k: 'value', value: 1 }],
                        ] }],
                    ] }] },
                    { method: 'insert', args: [{ k: 'component', name: 'FixtureMark' }, { k: 'object', entries: [
                        ['hits', { k: 'value', value: 0 }], ['kind', { k: 'slot', index: 1 }],
                    ] }] },
                ],
                slots: ['number', 'string'],
            },
        ]);
        // The calls are part of what the module is.
        const plain = lowerProgram([FIXTURE], builtinShapes());
        expect(emitC(plain.module, packLayout(plain.module.comps), [system()]).handshake.moduleContract)
            .toBe(c.handshake.moduleContract);
    });

    it('leaves a resource it only calls without a slot to mirror', () => {
        const sys = system();
        expect(sys.params.map((p) => p.type.k)).toEqual(['query', 'service', 'channel', 'channel', 'channel']);
    });

    it('appends, over JS objects, the records the host replays', () => {
        const marks = new Map<number, Row>([[1, { hits: 2, kind: 'b' }], [2, { hits: 0, kind: 'c' }]]);
        const world: EirWorld = {
            entities: [1, 2], comps: new Map([['FixtureMark', marks]]), resources: new Map(), sent: new Map(),
        };
        runSystem(system(), world);
        expect(world.sent!.get('call:0')).toEqual([[1, 6, true], [2, 2, false]]);
        expect(world.sent!.get('call:1')).toEqual([[3, 'b']]);
    });
});

describe('a setter on a namespace of the engine', () => {
    const engineCalls = (): EirSystem => {
        const sys = lowered.module.systems.find((s) => s.name === 'FixtureEngineCalls');
        if (!sys) throw new Error(JSON.stringify(lowered.diagnostics));
        expect(verifySystem(sys, lowered.module.comps, lowered.module.fns, lowered.module.structs)).toEqual([]);
        return inlineSystem(sys, lowered.module.fns);
    };

    it('is a deferred call on the namespace, by the name the engine exports it as', () => {
        const c = emitC(lowered.module, packLayout(lowered.module.comps), [engineCalls()]);
        expect(c.calls.map((site) => [site.receiver, site.chain])).toEqual([
            [{ kind: 'engine', name: 'FixtureMaterial' }, [{ method: 'setCull', args: [{ k: 'slot', index: 0 }, { k: 'value', value: 2 }] }]],
            [{ kind: 'engine', name: 'FixtureMaterial' }, [{ method: 'setUniform', args: [
                { k: 'slot', index: 0 }, { k: 'value', value: 'u_flash' }, { k: 'slot', index: 1 },
            ] }]],
        ]);
    });

    it('records the calls in the order the interpreter makes them', () => {
        const marks = new Map<number, Row>([[1, { hits: 2, kind: 'b' }], [2, { hits: 1, kind: 'c' }]]);
        const world: EirWorld = { entities: [1, 2], comps: new Map([['FixtureMark', marks]]), resources: new Map(), sent: new Map() };
        runSystem(engineCalls(), world);
        const [cull, uniform] = [...world.sent!.keys()];
        expect(world.sent!.get(cull!)).toEqual([[2]]);
        expect(world.sent!.get(uniform!)).toEqual([[2, 1], [1, 0.5]]);
    });

    it('is refused for a method the engine does not list', () => {
        expect(lowered.module.systems.some((s) => s.name === 'FixtureUnlistedCall')).toBe(false);
        expect(lowered.diagnostics.find((d) => d.system === 'FixtureUnlistedCall')?.message)
            .toMatch(/FixtureMaterial\.release\(\) is not one of the engine calls compiled code makes: FixtureMaterial\.setUniform, FixtureMaterial\.setCull/);
    });
});

describe.skipIf(!CC)('a deferred call in the emitted C', () => {
    it('appends the same records as the interpreter: the whole image agrees', () => {
        const sys = system();
        const layout = packLayout(lowered.module.comps);
        const exe = build(mkdtempSync(join(tmpdir(), 'estella-aot-calls-')), emitC(lowered.module, layout, [sys]), cSymbol(sys.name));
        const world = (): AbiMemory => {
            const mem = new AbiMemory(layout, 1 << 16);
            mem.addComponent('FixtureMark', 1, { hits: 2, kind: 'b' });
            mem.addComponent('FixtureMark', 2, { hits: 0, kind: 'c' });
            return mem;
        };
        const byInterp = world();
        const byC = world();
        runOnAbi(sys, byInterp, layout, lowered.module.fns);
        frameOfC(exe, byC, sys);
        expect(Buffer.from(byC.buffer).equals(Buffer.from(byInterp.buffer))).toBe(true);
        expect(engine().strings!.id('b')).toBeGreaterThan(0);
    });
});
