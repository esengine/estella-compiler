// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    system-heap.ts
 * @brief   A system body holding what a helper holds: an array of objects it
 *          builds from its rows, text, and helpers that take and return them.
 */
import { defineComponent, defineSystem, Query, Mut } from 'esengine';

export const Probe = defineComponent('FixtureProbe', { x: 0, y: 0, score: 0, flag: false });

interface Hit { x: number; y: number; weight: number }

/** Module constant tables: nothing writes them, so a body reads its own copy of each. */
const STEPS = [1, 2.5, 4 | 1];
const KINDS = [{ bonus: 10, tag: 'low' }, { bonus: 20, tag: 'high' }];

/** Written by the host, so not a table: what it holds is not its literal. */
export const LOG = [0];
export function note(n: number): void {
    LOG[0] = n;
}

/** The heaviest hit, or -1 for none: a helper compiled whole, given the system's array. */
function heaviest(hits: Hit[]): number {
    let best = -1;
    for (let i = 0; i < hits.length; i++) {
        if (best < 0 || hits[i]!.weight > hits[best]!.weight) best = i;
    }
    return best;
}

/** Text a helper makes and the system measures. */
function label(n: number): string {
    return n > 2 ? `big ${n}` : `n=${n}`;
}

export const heapSystem = defineSystem(
    [Query(Mut(Probe))],
    (probes) => {
        const hits: Hit[] = [];
        for (const [, p] of probes) hits.push({ x: p.x, y: p.y, weight: p.x * p.y });
        const k = heaviest(hits);
        const top = k >= 0 ? hits[k]!.weight : 0;
        let i = 0;
        for (const [, p] of probes) {
            const tag = label(p.x);
            const kind = KINDS[i % KINDS.length]!;
            p.score = tag.length + top + hits[i]!.y + STEPS[i % STEPS.length]! + (kind.tag === 'high' ? kind.bonus : 0);
            if (tag === 'n=1' || tag.startsWith('big')) p.flag = !p.flag;
            p.x = p.x + 1;
            i++;
        }
    },
    { name: 'FixtureSystemHeap' },
);

/** Reads the array the host writes: refused, where folding it would read a stale literal. */
export const loggedSystem = defineSystem(
    [Query(Mut(Probe))],
    (probes) => {
        for (const [, p] of probes) p.score = LOG[0]!;
    },
    { name: 'FixtureSystemLogged' },
);

/** A Set of the rows' entities and a Map counting by bucket, made and let go of within each call. */
export const setsSystem = defineSystem(
    [Query(Mut(Probe))],
    (probes) => {
        const flagged = new Set<number>();
        const buckets = new Map<number, number>();
        for (const [e, p] of probes) {
            if (p.flag) flagged.add(e);
            const b = Math.floor(p.x) % 3;
            buckets.set(b, buckets.has(b) ? buckets.get(b)! + 1 : 1);
        }
        for (const [e, p] of probes) {
            const b = Math.floor(p.x) % 3;
            p.score = buckets.get(b)! * 10 + (flagged.has(e) ? 1 : 0) + flagged.size * 100;
        }
    },
    { name: 'FixtureSystemSets' },
);
