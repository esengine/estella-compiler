// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    early-return.ts
 * @brief   A system that leaves early, after appending commands and while it
 *          holds text: what it appended is still handed over, what it holds let go.
 */
import { defineComponent, defineSystem, Query, Mut, Commands } from 'esengine';

export const Life = defineComponent('FixtureLife', { hp: 0, shown: 0 });

export const reapSystem = defineSystem(
    [Query(Mut(Life)), Commands()],
    (lives, cmds) => {
        let reaped = 0;
        for (const [e, l] of lives) {
            if (l.hp <= 0) {
                cmds.despawn(e);
                reaped++;
            }
        }
        const note = `reaped ${reaped}`;
        if (reaped > 0) return;
        for (const [, l] of lives) {
            l.hp = l.hp - 1;
            l.shown = note.length;
        }
    },
    { name: 'FixtureEarlyReturn' },
);
