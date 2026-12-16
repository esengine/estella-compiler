// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    strings.ts
 * @brief   Components with string fields, and what compiled code may do with them:
 *          compare one with a literal, and assign a literal.
 */
import { defineComponent, defineSystem, Query, Mut, Res, Time } from 'esengine';

const BOSS = 'boss';

export const Unit = defineComponent('FixtureUnit', {
    kind: 'grunt',
    speed: 2,
    state: 'idle',
    hp: 10,
});

/** A state machine over a string field. */
export const unitSystem = defineSystem(
    [Query(Mut(Unit))],
    (query) => {
        for (const [, u] of query) {
            if (u.kind === BOSS) u.speed = u.speed * 0.5;
            if (u.state === 'idle' && u.hp < 5) {
                u.state = 'flee';
            } else if (u.state !== 'flee') {
                u.state = u.hp > 8 ? 'fight' : 'idle';
            }
            const kind = u.kind;
            if (kind !== 'grunt') u.hp = u.hp + 1;
        }
    },
    { name: 'FixtureUnits' },
);

/** Queries a component with string fields and never touches them. */
export const bleedSystem = defineSystem(
    [Query(Mut(Unit)), Res(Time)],
    (query, time) => {
        for (const [, u] of query) {
            u.hp = u.hp - u.speed * time.delta;
        }
    },
    { name: 'FixtureBleed' },
);
