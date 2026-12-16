// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    calls.ts
 * @brief   Calls a system makes on a service resource and on Commands, which
 *          compiled code defers to records the host replays.
 */
import { defineComponent, defineSystem, Query, Mut, Res, Commands, Transform, FixtureTweens } from 'esengine';

export const Mark = defineComponent('FixtureMark', { hits: 0, kind: 'a' });

export const callSystem = defineSystem(
    [Query(Mut(Mark)), Res(FixtureTweens), Commands()],
    (query, tween, cmds) => {
        for (const [e, m] of query) {
            m.hits = m.hits + 1;
            tween.to(e, 3, m.hits * 2, { easing: 4, loop: m.hits > 1, label: 'pop' });
            if (m.hits > 2) {
                cmds.spawn()
                    .insert(Transform, { position: { x: m.hits, y: 0, z: 1 } })
                    .insert(Mark, { hits: 0, kind: m.kind });
            }
        }
    },
    { name: 'FixtureCalls' },
);
