// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    module-session-systems.ts
 * @brief   A system in another file reading and writing the session it imports,
 *          through a helper of that file and directly.
 */
import { defineComponent, defineSystem, Query, Mut, Res, Time } from 'esengine';
import { banner, banner as flag, frozen, session, toast, TUNING } from './module-session';

export const Counter = defineComponent('FixtureSessionCounter', { n: 0 });

export const sessionSystem = defineSystem(
    [Query(Mut(Counter)), Res(Time)],
    (query, time) => {
        if (toast.time > 0) toast.time = Math.max(0, toast.time - time.delta);
        if (frozen()) {
            session.fallenFor = Math.max(0, session.fallenFor - time.delta);
            if (session.paused && session.fallenFor === 0) session.paused = false;
            return;
        }
        session.rounds += 1;
        for (const [, c] of query) {
            c.n = c.n + TUNING.step + (toast.time > 0 ? 100 : 0) + (banner.up ? 1000 : 0);
            if (c.n % TUNING.every === 0) {
                session.paused = true;
                session.fallenFor = 0.25;
            }
        }
    },
    { name: 'FixtureSessionSystem' },
);

/** The host raising the banner, through the name this file gave it. */
export function raiseBanner(): void {
    flag.up = true;
}

export function lowerBanner(): void {
    flag.up = false;
}
