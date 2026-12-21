// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    quiet.ts — a test run leaves the machine usable and nothing behind:
 *          it and every compiler it starts run below normal priority, and what
 *          it writes is in one directory, deleted when the run passes and kept
 *          (a failure names files in it) when it does not.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { constants, setPriority, tmpdir } from 'node:os';
import { join } from 'node:path';

/** Set up in the process a run starts from, before its workers, which inherit both; the answer cleans up. */
export function runQuietly(suite: string): () => void {
    try { setPriority(constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not allowed here: it runs as it is */ }
    const names = ['TMP', 'TEMP', 'TMPDIR'] as const;
    const before = names.map((n) => process.env[n]);
    const dir = mkdtempSync(join(tmpdir(), `estella-run-${suite}-`));
    for (const n of names) process.env[n] = dir;
    return () => {
        names.forEach((n, i) => { if (before[i] === undefined) delete process.env[n]; else process.env[n] = before[i]; });
        // Vitest has set the exit code by now when a test failed.
        if (process.exitCode) return;
        try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* a scanner still has a file open: left behind */ }
    };
}
