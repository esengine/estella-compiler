// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    math-trig.ts
 * @brief   `Math.sin` and `Math.cos` written as a game writes them.
 */
import { defineSystem, Query, Mut, Transform } from 'esengine';

export const bobSystem = defineSystem(
    [Query(Mut(Transform))],
    (query) => {
        for (const [, t] of query) {
            t.position.y = Math.sin(t.position.x) * 2 + Math.cos(t.position.z);
        }
    },
    { name: 'FixtureMathBob' },
);
