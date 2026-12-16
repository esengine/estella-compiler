// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    random.ts
 * @brief   `Math.random` in a system: two draws in one expression, and one in a
 *          condition, so the order they are taken in is visible.
 */
import { defineComponent, defineSystem, Query, Mut } from 'esengine';

export const Dot = defineComponent('FixtureDot', { x: 0, hits: 0 });

export const jitterSystem = defineSystem(
    [Query(Mut(Dot))],
    (query) => {
        for (const [, d] of query) {
            d.x = d.x + (Math.random() - Math.random() * 2);
            if (Math.random() < 0.25) d.hits = d.hits + 1;
        }
    },
    { name: 'FixtureJitter' },
);

function noise(): number {
    return Math.random();
}

export const helperSystem = defineSystem(
    [Query(Mut(Dot))],
    (query) => {
        for (const [, d] of query) d.x = noise();
    },
    { name: 'FixtureNoiseHelper' },
);
