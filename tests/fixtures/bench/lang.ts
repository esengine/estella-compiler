// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    lang.ts — kernels over what JS programs are written with, not typed
 *          arrays: arrays of numbers, arrays of objects, objects holding arrays,
 *          and strings in arrays. Each builds its own data from `n` and answers
 *          one number, so node and the C are timed on the same work.
 */

interface Body { x: number; y: number; z: number; vx: number; vy: number; vz: number; m: number }

const PI = 3.141592653589793;
const SOLAR_MASS = 4 * PI * PI;
const DAYS = 365.24;

function bodies(): Body[] {
    return [
        { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, m: SOLAR_MASS },
        { x: 4.84143144246472090e+00, y: -1.16032004402742839e+00, z: -1.03622044471123109e-01,
            vx: 1.66007664274403694e-03 * DAYS, vy: 7.69901118419740425e-03 * DAYS, vz: -6.90460016972063023e-05 * DAYS, m: 9.54791938424326609e-04 * SOLAR_MASS },
        { x: 8.34336671824457987e+00, y: 4.12479856412430479e+00, z: -4.03523417114321381e-01,
            vx: -2.76742510726862411e-03 * DAYS, vy: 4.99852801234917238e-03 * DAYS, vz: 2.30417297573763929e-05 * DAYS, m: 2.85885980666130812e-04 * SOLAR_MASS },
        { x: 1.28943695621391310e+01, y: -1.51111514016986312e+01, z: -2.23307578892655734e-01,
            vx: 2.96460137564761618e-03 * DAYS, vy: 2.37847173959480950e-03 * DAYS, vz: -2.96589568540237556e-05 * DAYS, m: 4.36624404335156298e-05 * SOLAR_MASS },
        { x: 1.53796971148509165e+01, y: -2.59193146099879641e+01, z: 1.79258772950371181e-01,
            vx: 2.68067772490389322e-03 * DAYS, vy: 1.62824170038242295e-03 * DAYS, vz: -9.51592254519715870e-05 * DAYS, m: 5.15138902046611451e-05 * SOLAR_MASS },
    ];
}

/** n-body with each body an object in an array: the same arithmetic as nbody.ts, through fields. */
export function particles(n: number): number {
    const bs = bodies();
    for (let s = 0; s < n; s++) {
        for (let i = 0; i < bs.length; i++) {
            const a = bs[i]!;
            for (let j = i + 1; j < bs.length; j++) {
                const b = bs[j]!;
                const dx = a.x - b.x;
                const dy = a.y - b.y;
                const dz = a.z - b.z;
                const d2 = dx * dx + dy * dy + dz * dz;
                const mag = 0.01 / (d2 * Math.sqrt(d2));
                a.vx -= dx * b.m * mag; a.vy -= dy * b.m * mag; a.vz -= dz * b.m * mag;
                b.vx += dx * a.m * mag; b.vy += dy * a.m * mag; b.vz += dz * a.m * mag;
            }
        }
        for (let i = 0; i < bs.length; i++) {
            const a = bs[i]!;
            a.x += 0.01 * a.vx; a.y += 0.01 * a.vy; a.z += 0.01 * a.vz;
        }
    }
    let e = 0;
    for (let i = 0; i < bs.length; i++) e += bs[i]!.x + bs[i]!.vy;
    return e;
}

/** An array of numbers grown by push, then passed over: a sieve of primes below n. */
export function sieve(n: number): number {
    const marks: number[] = [];
    for (let i = 0; i < n; i++) marks.push(1);
    let count = 0;
    for (let i = 2; i < n; i++) {
        if (marks[i] === 1) {
            count++;
            for (let k = i + i; k < n; k += i) marks[k] = 0;
        }
    }
    return count;
}

interface Pt { x: number; y: number }

/** Small objects made and dropped in a loop, kept in an array a while: what allocation and counting cost. */
export function churn(n: number): number {
    const ring: Pt[] = [];
    for (let i = 0; i < 64; i++) ring.push({ x: i, y: 0 });
    let s = 0;
    for (let i = 0; i < n; i++) {
        const k = i % 64;
        const old = ring[k]!;
        ring[k] = { x: old.y + 1, y: old.x * 0.5 + i % 7 };
        s += ring[k]!.x;
    }
    return s;
}

interface Cell { count: number; items: number[] }

/** Objects holding arrays: points dropped into a grid of cells, each cell's array grown, then read. */
export function grid(n: number): number {
    const cells: Cell[] = [];
    for (let i = 0; i < 256; i++) cells.push({ count: 0, items: [] });
    let seed = 12345;
    for (let i = 0; i < n; i++) {
        seed = (Math.imul(seed, 1103515245) + 12345) | 0;
        const c = cells[(seed >>> 8) & 255]!;
        c.items.push(i);
        c.count++;
        if (c.items.length > 32) c.items.length = 0;
    }
    let s = 0;
    for (let i = 0; i < cells.length; i++) s += cells[i]!.count * 3 + cells[i]!.items.length;
    return s;
}

/** Strings kept in an array: words made, searched for and joined. */
export function words(n: number): number {
    const ws: string[] = [];
    for (let i = 0; i < 200; i++) ws.push(`w${i % 50}`);
    let hits = 0;
    let total = 0;
    for (let i = 0; i < n; i++) {
        const w = `w${i % 60}`;
        if (ws.includes(w)) hits++;
        const line = ws[i % 200]! + '-' + w;
        total += line.length;
    }
    return hits * 1000 + total;
}
