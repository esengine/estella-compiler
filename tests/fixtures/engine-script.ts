// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    engine-script.ts
 * @brief   A system over a component the ENGINE defines in script: nothing in
 *          this program declares its shape, so only the engine's facts can.
 */
import { defineSystem, Query, Mut, Res, ResMut, Time, FixtureVitals, FixtureOverlay } from 'esengine';

export const vitalsSystem = defineSystem(
    [Query(Mut(FixtureVitals)), Res(Time)],
    (query, time) => {
        for (const [, v] of query) {
            if (v.dead) continue;
            v.current = v.current - (v.label === 'poisoned' ? 2 : 1) * time.delta;
            if (v.current <= 0) {
                v.dead = true;
                v.label = 'gone';
            }
        }
    },
    { name: 'FixtureVitalsDrain' },
);

/** Toggles a resource the engine defines in script. */
export const overlaySystem = defineSystem(
    [ResMut(FixtureOverlay)],
    (overlay) => {
        overlay.modify((o: { enabled: boolean; scale: number }) => { o.enabled = !o.enabled; o.scale = o.scale * 2; });
    },
    { name: 'FixtureOverlayToggle' },
);
