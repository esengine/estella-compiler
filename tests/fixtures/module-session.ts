// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    module-session.ts
 * @brief   Session state the way games keep it: one exported object, some of it
 *          numbers and booleans, some of it not, and a helper that asks of it.
 */

export const session = {
    paused: false,
    fallenFor: 0,
    /** Stays on the host: not a literal number or boolean. */
    restore: null as number | null,
    rounds: 0,
};

/** Written by the host between frames: what it holds is not its initializer. */
export const toast = { time: 0 };

/** Written by the host only under another name, in another file. */
export const banner = { up: false };

/** Never written, so its members fold. */
export const TUNING = { step: 2, every: 5 };

export function frozen(): boolean {
    return session.paused || session.fallenFor > 0;
}

export function showToast(seconds: number): void {
    toast.time = seconds;
}

export function resetSession(): void {
    session.paused = false;
    session.fallenFor = 0;
    session.restore = null;
    session.rounds = 0;
    toast.time = 0;
}
