// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    link.test.ts
 * @brief   The link unit: a module linked into the app hands its host what a
 *          loader would have read out of a library, before main.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    CFLAGS, compilerFlags, abiHashFor, builtinShapes, emitC, findHostCC, inlineSystem, lowerProgram, packLayout,
} from '../src/index';

const CC = findHostCC();
const MOVE = resolve(fileURLToPath(new URL('./fixtures/move.ts', import.meta.url)));

/** A stand-in host: records what the link unit registers, and prints it from main. */
const HOST_C = `#include <stdio.h>
#include <inttypes.h>
#include "estella_abi.h"
static const uint64_t *g_hash; static const EsSystemDecl *g_systems; static const uint32_t *g_count;
static uint32_t (*g_lo)(void); static uint32_t (*g_hi)(void);
void es_aot_register_linked(const uint64_t *hash, const EsSystemDecl *systems, const uint32_t *count,
                            uint32_t (*lo)(void), uint32_t (*hi)(void)) {
    g_hash = hash; g_systems = systems; g_count = count; g_lo = lo; g_hi = hi;
}
int main(void) {
    if (!g_hash) { printf("not registered\\n"); return 1; }
    printf("%016" PRIx64 " %08" PRIx32 "%08" PRIx32 " %" PRIu32 " %s\\n",
           *g_hash, g_hi(), g_lo(), *g_count, g_systems[0].name);
    return 0;
}
`;

describe.skipIf(!CC)('the link unit', () => {
    it('registers the declaration table and handshake before main', () => {
        const lowered = lowerProgram([MOVE], builtinShapes());
        const sys = lowered.module.systems.map((s) => inlineSystem(s, lowered.module.fns));
        const c = emitC(lowered.module, packLayout(lowered.module.comps), sys, 8);
        const dir = mkdtempSync(join(tmpdir(), 'estella-aot-link-'));
        const files: Record<string, string> = {
            'estella_abi.h': c.header, 'estella_offsets.h': c.offsets,
            'systems.c': c.source, 'systems_decl.c': c.decls, 'systems_link.c': c.link, 'host.c': HOST_C,
        };
        for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
        const exe = join(dir, `host${process.platform === 'win32' ? '.exe' : ''}`);
        const built = spawnSync(CC!, [...CFLAGS, ...compilerFlags(CC!), '-Wall', '-Wextra', '-o', exe,
            ...['systems.c', 'systems_decl.c', 'systems_link.c', 'host.c'].map((f) => join(dir, f)), '-lm'],
        { encoding: 'utf8' });
        expect(built.status, built.stderr).toBe(0);
        expect(built.stderr.trim(), 'the link unit compiles without a warning').toBe('');
        const [hash, contract, count, first] = execFileSync(exe, { encoding: 'utf8' }).trim().split(' ');
        expect(hash).toBe(abiHashFor(c.handshake.engineAbi, 8));
        expect(contract).toBe(c.handshake.moduleContract);
        expect(Number(count)).toBe(sys.length);
        expect(first).toBe('MoveSystem');
    });
});
