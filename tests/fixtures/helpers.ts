// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    helpers.ts
 * @brief   Systems calling helpers that are more than one return: loops,
 *          branches, early returns, locals, an object held by value, a helper
 *          calling a helper and one calling itself. Each is compiled whole, a C
 *          function the system calls; one that throws ends its system's call.
 */
import { defineComponent, defineSystem, Query, Mut, Commands } from 'esengine';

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

/** A helper that makes an array, on the engine's heap where the module shares its memory. */
function sumOf(n: number): number {
    const xs: number[] = [];
    for (let i = 0; i < Math.floor(Math.abs(n)) % 40; i++) xs.push(i * 0.5);
    let s = 0;
    for (let i = 0; i < xs.length; i++) s += xs[i]!;
    return s + xs.length;
}

/** A helper that makes strings: literals, numbers written out, joined and measured. */
function label(n: number): number {
    let t = 'step ';
    for (let i = 0; i < 3; i++) t += String(n + i) + (i < 2 ? ', ' : '');
    return t.length + t.indexOf('1') + (t.startsWith('step') ? 100 : 0);
}

export const heapSystem = defineSystem(
    [Query(Mut(Body))],
    (query) => {
        for (const [, b] of query) {
            b.hits = sumOf(b.steps);
            b.angle = label(b.hits * 0.25);
        }
    },
    { name: 'FixtureHeapHelper' },
);

interface Pin { at: number }

/** A helper reading a field of an element an array of objects may not have: undefined's field throws, as in JS. */
function pinAt(n: number): number {
    const pins: Pin[] = [{ at: 1 }, { at: 2 }, { at: 3 }];
    return pins[Math.floor(Math.abs(n)) % 13 === 0 ? 4 : 1]!.at;
}

/** A helper reading the length of a string an array of strings may not have: the same TypeError. */
function tagLength(n: number): number {
    const tags: string[] = ['a', 'bb', 'ccc', 'dddd', 'eeeee', 'ffffff'];
    return tags[Math.floor(Math.abs(n)) % 17 === 0 ? 9 : 2]!.length;
}

/**
 * A system whose helpers throw on some rows: the rows before it are written, the despawns before it applied, and
 * the call ends in the TypeError JS has.
 */
export const throwSystem = defineSystem(
    [Query(Mut(Body)), Commands()],
    (query, cmds) => {
        for (const [e, b] of query) {
            b.steps = b.steps + 1;
            if (b.steps % 9 === 0) cmds.despawn(e);
            b.hits = b.hits + tagLength(b.steps) * 10 + pinAt(b.steps);
        }
    },
    { name: 'FixtureThrowHelper' },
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

/** Two one-return helpers calling each other, the first written before the second. */
function evenSteps(n: number): boolean {
    return n <= 0 ? true : oddSteps(n - 1);
}

function oddSteps(n: number): boolean {
    return n <= 0 ? false : evenSteps(n - 1);
}

/** Two helpers of statements calling each other, the first written before the second. */
function fall(n: number, v: number): number {
    let x = v;
    if (n <= 0) return x;
    for (let i = 0; i < 2; i++) x = x * 0.75 + i;
    return rise(n - 1, x);
}

function rise(n: number, v: number): number {
    if (n <= 0) return v + 1;
    const x = v * 1.5 - 1;
    return fall(n - 1, x);
}

/** One return calling nothing: inlined, though the module holds cycles. */
const half = (a: number): number => a * 0.5;

export const cycleSystem = defineSystem(
    [Query(Mut(Body))],
    (query) => {
        for (const [, b] of query) {
            const k = Math.floor(Math.abs(b.steps)) % 25;
            b.hits = (evenSteps(k) ? 1 : 0) + fall(k, half(b.angle));
            b.steps = b.steps + 1;
        }
    },
    { name: 'FixtureCycle' },
);
