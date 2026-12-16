// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    module-state.ts
 * @brief   A system's per-frame state kept where games keep it: in its own
 *          module's top-level `let`s.
 */
import { defineComponent, defineSystem, Query, Mut, Res, Time } from 'esengine';

let timer = 0;
let spawned = 0;
let armed = false;
let label = 'not shared: a string';
const LIMIT = 3;

export const Ticker = defineComponent('FixtureTicker', { n: 0 });

export const tickSystem = defineSystem(
    [Query(Mut(Ticker)), Res(Time)],
    (query, time) => {
        timer += time.delta;
        if (timer < 0.5) return;
        timer = 0;
        armed = !armed;
        if (spawned >= LIMIT) return;
        spawned++;
        for (const [, t] of query) t.n = t.n + (armed ? 1 : 10);
    },
    { name: 'FixtureModuleTicker' },
);

/** The bindings as the rest of the game sees them. */
export function readState(): { timer: number; spawned: number; armed: boolean; label: string } {
    return { timer, spawned, armed, label };
}

export function resetState(): void {
    timer = 0; spawned = 0; armed = false; label = 'not shared: a string';
}
