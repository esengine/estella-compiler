// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    filters.ts
 * @brief   Queries that leave out rows having a component: `.without(X)`.
 */
import { defineComponent, defineTag, defineSystem, Query, Mut } from 'esengine';

export const Drift = defineComponent('FixtureDrift', { x: 0, speed: 1 });
export const Pinned = defineTag('FixturePinned');
export const Heavy = defineComponent('FixtureHeavy', { mass: 5 });

export const driftSystem = defineSystem(
    [Query(Mut(Drift)).without(Pinned), Query(Mut(Drift)).without(Pinned).without(Heavy)],
    (moving, light) => {
        for (const [, d] of moving) d.x = d.x + d.speed;
        for (const [, d] of light) d.x = d.x + 100;
    },
    { name: 'FixtureDriftFiltered' },
);

/** A filter the subset does not carry yet stays a refusal. */
export const withSystem = defineSystem(
    [Query(Mut(Drift)).with(Heavy)],
    (heavy) => {
        for (const [, d] of heavy) d.x = 0;
    },
    { name: 'FixtureWithFilter' },
);
