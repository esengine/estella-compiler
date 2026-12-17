// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    helpers.ts
 * @brief   Systems calling helpers that are more than one return: loops,
 *          branches, early returns, locals, an object held by value, a helper
 *          calling a helper and one calling itself. Each is compiled whole, a C
 *          function the system calls; one that needs a heap is refused.
 */
import { defineComponent, defineSystem, Query, Mut } from 'esengine';

export const Body = defineComponent('FixtureBody', { angle: 0, steps: 0, hits: 0 });

const PI = 3.141592653589793;

/** Into (-PI, PI], a turn at a time. */
function wrapAngle(a: number): number {
    let x = a;
    while (x > PI) x -= 2 * PI;
    while (x <= -PI) x += 2 * PI;
    return x;
}

/** Collatz steps, at most 200: an early return from a loop. */
function collatz(n: number): number {
    let k = Math.floor(Math.abs(n)) % 1000;
    for (let i = 0; i < 200; i++) {
        if (k <= 1) return i;
        k = k % 2 === 0 ? k / 2 : 3 * k + 1;
    }
    return 200;
}

interface V { x: number; y: number }

/** An object held by value, made and read in the helper. */
function spin(a: number, r: number): number {
    const v: V = { x: r * a, y: r - a };
    const w: V = { x: v.y, y: -v.x };
    return w.x * 2 + w.y;
}

function inside(a: number): boolean {
    if (a > 1) return false;
    if (a < -1) return false;
    return true;
}

/** A helper calling a helper, and itself. */
function depth(n: number): number {
    if (n <= 0 || !inside(n / 10)) return 0;
    return 1 + depth(n - 3);
}

/** One return calling itself: inlined once, the call inside it kept. */
function tri(n: number): number {
    return n <= 0 ? 0 : n + tri(n - 1);
}

export const turnSystem = defineSystem(
    [Query(Mut(Body))],
    (query) => {
        for (const [, b] of query) {
            b.angle = wrapAngle(b.angle + 1.7);
            b.steps = collatz(b.steps + 7) + depth(b.steps) + tri(Math.floor(Math.abs(b.steps)) % 30);
            if (inside(b.angle)) b.hits = b.hits + spin(b.angle, 2);
        }
    },
    { name: 'FixtureTurn' },
);

/** A helper that makes an array: refused, and the system calling it with it. */
function sumOf(n: number): number {
    const xs: number[] = [];
    for (let i = 0; i < n; i++) xs.push(i);
    return xs.length;
}

export const heapSystem = defineSystem(
    [Query(Mut(Body))],
    (query) => {
        for (const [, b] of query) b.hits = sumOf(3);
    },
    { name: 'FixtureHeapHelper' },
);

/** A helper that draws: refused, as a one-return one is, since only a system has random state. */
function jitter(n: number): number {
    let s = 0;
    for (let i = 0; i < n; i++) s += Math.random();
    return s;
}

export const drawSystem = defineSystem(
    [Query(Mut(Body))],
    (query) => {
        for (const [, b] of query) b.hits = jitter(2);
    },
    { name: 'FixtureDrawHelper' },
);
