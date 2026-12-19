// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    calls.ts
 * @brief   Calls a system makes on a service resource and on Commands, which
 *          compiled code defers to records the host replays.
 */
import { defineComponent, defineSystem, Query, Mut, Res, Commands, Transform, FixtureTweens, FixtureMaterial as Mats } from 'esengine';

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

/** Setters on a namespace of the engine, under the name this file imported it as. */
export const engineCallSystem = defineSystem(
    [Query(Mark)],
    (query) => {
        for (const [, m] of query) {
            if (m.hits > 1) Mats.setCull(m.hits, 2);
            Mats.setUniform(m.hits, 'u_flash', m.hits * 0.5);
        }
    },
    { name: 'FixtureEngineCalls' },
);

/** A method the engine does not list: it may read back or throw, so it is made where it is written. */
export const unlistedCallSystem = defineSystem(
    [Query(Mark)],
    (query) => {
        for (const [, m] of query) Mats.release(m.hits);
    },
    { name: 'FixtureUnlistedCall' },
);
