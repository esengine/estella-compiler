// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    records.ts
 * @brief   A system appending more records in one call than the host's buffer holds: they grow (records.h).
 */
import { defineComponent, defineSystem, Query, Mut, Commands } from 'esengine';

export const Ember = defineComponent('FixtureEmber', { heat: 0 });

/** Every ember that has cooled despawns, in one call: hundreds of commands where the host's buffer holds 256. */
export const coolSystem = defineSystem(
    [Query(Mut(Ember)), Commands()],
    (query, cmds) => {
        for (const [e, m] of query) {
            m.heat = m.heat - 1;
            if (m.heat <= 0) cmds.despawn(e);
        }
    },
    { name: 'FixtureCool' },
);
