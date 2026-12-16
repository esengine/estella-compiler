// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    math-trig.test.ts
 * @brief   `Math.sin` compiles exactly when the engine's builds run it as the
 *          engine's own `sin`, and lowers to the same call `exact.sin` does.
 */
import { describe, it, expect } from 'vitest';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtinShapes, installEngine, lowerProgram, printSystem } from '../src/index';
import { fixtureEngine } from './fixtureEngine';

const FIXTURE = resolve(fileURLToPath(new URL('./fixtures/math-trig.ts', import.meta.url)));

describe('Math.sin and Math.cos', () => {
    it('are refused where the engine leaves them to the host', () => {
        const result = lowerProgram([FIXTURE], builtinShapes());
        expect(result.module.systems).toEqual([]);
        expect(result.diagnostics[0]?.message).toMatch(/call exact\.sin instead/);
    });

    it("compile to the engine's sin and cos where its builds replace them", () => {
        installEngine({ ...fixtureEngine, exact: { ...fixtureEngine.exact, replacesMath: true } });
        try {
            const result = lowerProgram([FIXTURE], builtinShapes());
            const sys = result.module.systems.find((s) => s.name === 'FixtureMathBob');
            expect(sys, JSON.stringify(result.diagnostics)).toBeDefined();
            // The same call `exact.sin` lowers to, so both share one C kernel and one interpreter path.
            expect(printSystem(sys!)).toMatch(/sin\(.*\).*cos\(/);
        } finally {
            installEngine(fixtureEngine);
        }
    });
});
