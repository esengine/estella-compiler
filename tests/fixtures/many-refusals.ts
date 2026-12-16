// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    many-refusals.ts
 * @brief   One system with several independent refusals, and uses of a refused
 *          parameter that are only their consequence.
 */
import { defineSystem, Query, Mut, Transform, GetWorld } from 'esengine';

export const manySystem = defineSystem(
    [Query(Mut(Transform)), GetWorld()],
    (query, world) => {
        for (const [, t] of query) {
            t.position.x = Math.hypot(t.position.x, 1);
        }
        world.spawn();
        const nothing = null;
        for (const [, t] of query) {
            t.position.y = t.position.y + 1;
        }
    },
    { name: 'FixtureMany' },
);
