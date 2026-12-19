// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    collect-open.ts
 * @brief   Refusals with a body behind them that still has to be read: a
 *          component with no shape, and a query filter.
 */
import { defineSystem, Query, Mut, Transform, Unshaped } from 'esengine';

export const openSystem = defineSystem(
    [Query(Mut(Unshaped), Transform).with(Transform)],
    (query) => {
        for (const [, u, t] of query) {
            const far = Math.hypot(t.position.x, t.position.y);
            u.label = far;
        }
    },
    { name: 'FixtureOpen' },
);
