// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    nbody.ts — the Benchmarks Game n-body, written as a kernel: five
 *          bodies held as one Float64Array per quantity.
 */

const PI = 3.141592653589793;
const SOLAR_MASS = 4 * PI * PI;
const DAYS_PER_YEAR = 365.24;

/** Sizes the caller allocates, in order: x, y, z, vx, vy, vz, mass. */
export const ARRAYS = [5, 5, 5, 5, 5, 5, 5];

function body(x: Float64Array, y: Float64Array, z: Float64Array, vx: Float64Array, vy: Float64Array, vz: Float64Array,
    mass: Float64Array, i: number, px: number, py: number, pz: number, pvx: number, pvy: number, pvz: number, m: number): number {
    x[i] = px; y[i] = py; z[i] = pz;
    vx[i] = pvx * DAYS_PER_YEAR; vy[i] = pvy * DAYS_PER_YEAR; vz[i] = pvz * DAYS_PER_YEAR;
    mass[i] = m * SOLAR_MASS;
    return i;
}

export function init(x: Float64Array, y: Float64Array, z: Float64Array, vx: Float64Array, vy: Float64Array,
    vz: Float64Array, mass: Float64Array): number {
    body(x, y, z, vx, vy, vz, mass, 0, 0, 0, 0, 0, 0, 0, 1);
    body(x, y, z, vx, vy, vz, mass, 1, 4.84143144246472090e+00, -1.16032004402742839e+00, -1.03622044471123109e-01,
        1.66007664274403694e-03, 7.69901118419740425e-03, -6.90460016972063023e-05, 9.54791938424326609e-04);
    body(x, y, z, vx, vy, vz, mass, 2, 8.34336671824457987e+00, 4.12479856412430479e+00, -4.03523417114321381e-01,
        -2.76742510726862411e-03, 4.99852801234917238e-03, 2.30417297573763929e-05, 2.85885980666130812e-04);
    body(x, y, z, vx, vy, vz, mass, 3, 1.28943695621391310e+01, -1.51111514016986312e+01, -2.23307578892655734e-01,
        2.96460137564761618e-03, 2.37847173959480950e-03, -2.96589568540237556e-05, 4.36624404335156298e-05);
    body(x, y, z, vx, vy, vz, mass, 4, 1.53796971148509165e+01, -2.59193146099879641e+01, 1.79258772950371181e-01,
        2.68067772490389322e-03, 1.62824170038242295e-03, -9.51592254519715870e-05, 5.15138902046611451e-05);
    let px = 0;
    let py = 0;
    let pz = 0;
    for (let i = 0; i < 5; i++) {
        px += vx[i]! * mass[i]!;
        py += vy[i]! * mass[i]!;
        pz += vz[i]! * mass[i]!;
    }
    vx[0] = -px / SOLAR_MASS;
    vy[0] = -py / SOLAR_MASS;
    vz[0] = -pz / SOLAR_MASS;
    return energy(x, y, z, vx, vy, vz, mass);
}

export function energy(x: Float64Array, y: Float64Array, z: Float64Array, vx: Float64Array, vy: Float64Array,
    vz: Float64Array, mass: Float64Array): number {
    let e = 0;
    for (let i = 0; i < 5; i++) {
        e += 0.5 * mass[i]! * (vx[i]! * vx[i]! + vy[i]! * vy[i]! + vz[i]! * vz[i]!);
        for (let j = i + 1; j < 5; j++) {
            const dx = x[i]! - x[j]!;
            const dy = y[i]! - y[j]!;
            const dz = z[i]! - z[j]!;
            e -= (mass[i]! * mass[j]!) / Math.sqrt(dx * dx + dy * dy + dz * dz);
        }
    }
    return e;
}

export function run(x: Float64Array, y: Float64Array, z: Float64Array, vx: Float64Array, vy: Float64Array,
    vz: Float64Array, mass: Float64Array, steps: number): number {
    const dt = 0.01;
    for (let s = 0; s < steps; s++) {
        for (let i = 0; i < 5; i++) {
            for (let j = i + 1; j < 5; j++) {
                const dx = x[i]! - x[j]!;
                const dy = y[i]! - y[j]!;
                const dz = z[i]! - z[j]!;
                const d2 = dx * dx + dy * dy + dz * dz;
                const mag = dt / (d2 * Math.sqrt(d2));
                const mi = mass[i]! * mag;
                const mj = mass[j]! * mag;
                vx[i] = vx[i]! - dx * mj; vy[i] = vy[i]! - dy * mj; vz[i] = vz[i]! - dz * mj;
                vx[j] = vx[j]! + dx * mi; vy[j] = vy[j]! + dy * mi; vz[j] = vz[j]! + dz * mi;
            }
        }
        for (let i = 0; i < 5; i++) {
            x[i] = x[i]! + dt * vx[i]!;
            y[i] = y[i]! + dt * vy[i]!;
            z[i] = z[i]! + dt * vz[i]!;
        }
    }
    return energy(x, y, z, vx, vy, vz, mass);
}
