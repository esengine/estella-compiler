// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    engine-script.test.ts
 * @brief   A component the engine defines in script gets its shape from the
 *          engine's facts, and a system over it lowers like any other.
 */
import { describe, it, expect } from 'vitest';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    builtinShapes, inlineSystem, lowerProgram, moduleDeclarations, runSystem, verifySystem, STR, BOOL, F64,
    type EirWorld, type Row,
} from '../src/index';
import { vitalsSystem } from './fixtures/engine-script';
import type { StubSystem } from './stubs/esengine';

const FIXTURE = resolve(fileURLToPath(new URL('./fixtures/engine-script.ts', import.meta.url)));

function world(): EirWorld {
    const rows = new Map<number, Row>();
    [[3, 'fine'], [1, 'poisoned'], [0.01, 'fine'], [8, 'poisoned']].forEach(([current, label], i) => {
        rows.set(i + 1, { current, label, dead: false } as unknown as Row);
    });
    return {
        entities: [1, 2, 3, 4],
        comps: new Map([['FixtureVitals', rows]]),
        resources: new Map<string, Row>([['Time', { delta: 0.25, elapsed: 0, frameCount: 0 }]]),
    };
}

describe('a resource the engine defines in script', () => {
    it('lowers like a project resource, and the manifest carries its field order', () => {
        const lowered = lowerProgram([FIXTURE], builtinShapes());
        const sys = lowered.module.systems.find((s) => s.name === 'FixtureOverlayToggle');
        expect(sys, JSON.stringify(lowered.diagnostics)).toBeDefined();
        expect(verifySystem(sys!, lowered.module.comps, lowered.module.fns, lowered.module.structs)).toEqual([]);
        const decl = moduleDeclarations(lowered.module, [inlineSystem(sys!, lowered.module.fns)])[0]!;
        expect(decl.resources).toEqual([{ name: 'FixtureOverlay', mut: true, fields: ['enabled', 'scale'] }]);
    });
});

describe('a component the engine defines in script', () => {
    it('has the shape the engine gives it, in slot order', () => {
        const shape = builtinShapes().get('FixtureVitals')!;
        expect(shape.storage).toBe('host');
        expect([...shape.fields.entries()].map(([k, f]) => [k, f.type])).toEqual([
            ['current', F64], ['label', STR], ['dead', BOOL],
        ]);
    });

    it('lets a system over it lower, and run as node runs it', () => {
        const lowered = lowerProgram([FIXTURE], builtinShapes());
        const sys = lowered.module.systems.find((s) => s.name === 'FixtureVitalsDrain');
        expect(sys, JSON.stringify(lowered.diagnostics)).toBeDefined();
        expect(verifySystem(sys!, lowered.module.comps, lowered.module.fns, lowered.module.structs)).toEqual([]);
        const byEir = world();
        const byNode = world();
        for (let f = 0; f < 12; f++) {
            runSystem(inlineSystem(sys!, lowered.module.fns), byEir);
            const rows = byNode.comps.get('FixtureVitals')!;
            (vitalsSystem as unknown as StubSystem).fn({
                *[Symbol.iterator]() { for (const e of byNode.entities) yield [e, rows.get(e)!]; },
            }, byNode.resources.get('Time'));
        }
        expect(byEir.comps.get('FixtureVitals')).toEqual(byNode.comps.get('FixtureVitals'));
        expect([...byEir.comps.get('FixtureVitals')!.values()].filter((r) => r['dead']).length).toBe(3);
    });
});
