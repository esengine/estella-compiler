// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    collect.test.ts
 * @brief   Collecting every refusal of a system, for a measurement that has to
 *          know everything a system needs rather than the first thing it hit.
 */
import { describe, it, expect } from 'vitest';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtinShapes, lowerProgram } from '../src/index';

const FIXTURE = resolve(fileURLToPath(new URL('./fixtures/many-refusals.ts', import.meta.url)));

const OPEN = resolve(fileURLToPath(new URL('./fixtures/collect-open.ts', import.meta.url)));

describe('collecting every refusal', () => {
    it('reads the body behind a component with no shape and behind a query filter', () => {
        const result = lowerProgram([OPEN], builtinShapes(), { collect: true });
        const messages = (result.refusals ?? []).filter((d) => d.system === 'FixtureOpen').map((d) => d.message);
        expect(messages).toEqual([
            expect.stringMatching(/query filter \.with\(\) is not lowered yet/),
            expect.stringMatching(/no declared shape for component 'Unshaped'/),
            // What the body needs as well — hidden while the parameter was refused whole.
            expect.stringMatching(/Math\.hypot/),
        ]);
        // Without collecting, the first refusal is the whole answer, as before.
        expect(lowerProgram([OPEN], builtinShapes()).diagnostics[0]?.message).toMatch(/query filter/);
    });

    it('reports each independent one, and not what only follows from an earlier one', () => {
        const result = lowerProgram([FIXTURE], builtinShapes(), { collect: true });
        const messages = (result.refusals ?? []).filter((d) => d.system === 'FixtureMany').map((d) => d.message);
        expect(messages).toHaveLength(3);
        expect(messages[0]).toMatch(/'GetWorld' is not a parameter intrinsic/);
        expect(messages[1]).toMatch(/Math\.hypot/);
        expect(messages[2]).toMatch(/RegularExpressionLiteral/);
        // `world.spawn()` uses the refused parameter: a consequence, not a fourth.
        expect(messages.join('\n')).not.toMatch(/world/);
        // Still a refusal: a system refused anywhere does not compile.
        expect(result.module.systems.map((s) => s.name)).not.toContain('FixtureMany');
        expect(result.diagnostics.filter((d) => d.system === 'FixtureMany')).toHaveLength(1);
    });

    it('changes nothing when not asked for', () => {
        const result = lowerProgram([FIXTURE], builtinShapes());
        expect(result.refusals).toBeUndefined();
        expect(result.diagnostics.filter((d) => d.system === 'FixtureMany').map((d) => d.message))
            .toEqual([expect.stringMatching(/GetWorld/)]);
    });
});
