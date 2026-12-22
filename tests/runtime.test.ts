// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    runtime.test.ts — the language runtime as C files (runtime/*.h): the embedded copy the compiler
 *          writes from is the files as they are, and each header a module can get, with every part it may
 *          hold, compiles on its own with no warning, natively and on the engine's heap.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CFLAGS, compilerFlags, findHostCC, moduleHeader, proveHostCC } from '../src/index';
import { HOLE_HI, HOLE_LO } from '../src/runtime';
import { fixtureEngine } from './fixtureEngine';
// @ts-expect-error a plain script, without types
import { generated } from '../tools/embed-runtime.mjs';

describe('the runtime C files', () => {
    it('are what src/runtime.generated.ts holds (node tools/embed-runtime.mjs rewrites it)', () => {
        const now = readFileSync(resolve('src/runtime.generated.ts'), 'utf8').replace(/\r\n/g, '\n');
        expect(now === (generated() as string), 'src/runtime.generated.ts is stale: run node tools/embed-runtime.mjs').toBe(true);
    });

    it('mark a hole with the bits the wrapper writes', () => {
        const list = readFileSync(resolve('runtime/list.h'), 'utf8');
        expect(Number(/#define ES_HOLE_HI (0x[0-9a-f]+)u/.exec(list)?.[1])).toBe(HOLE_HI);
        expect(Number(/#define ES_HOLE_LO (0x[0-9a-f]+)u/.exec(list)?.[1])).toBe(HOLE_LO);
    });
});

/** Every header a module can get: no counted values, each kind on its own, and all of them, with and without trigonometry. */
const HEADERS: readonly [string, string][] = [
    ['math only', moduleHeader(null)],
    ['exact trigonometry', moduleHeader(fixtureEngine.exact.coefficients)],
    ['strings', moduleHeader(null, { strings: true })],
    ['arrays of numbers', moduleHeader(null, { lists: true })],
    ['objects', moduleHeader(null, { objects: true })],
    ['arrays of objects', moduleHeader(null, { objects: true, objectLists: true })],
    ['numbers from text', moduleHeader(null, { strings: true, numbers: true })],
    ['arrays of strings', moduleHeader(null, { strings: true, stringLists: true })],
    ['everything', moduleHeader(fixtureEngine.exact.coefficients,
        { strings: true, numbers: true, lists: true, objects: true, objectLists: true, stringLists: true })],
];

/**
 * How each is built: as a module for a host to load, counting what is alive (the differentials), and on the
 * engine's heap. That is a wasm build's, whose imports name their wasm module in attributes a host compiler
 * ignores: the one warning let through, the rest of that C checked as the others are.
 */
const MODES: readonly [string, readonly string[]][] = [
    ['native', []],
    ['counting', ['-DES_REF_COUNT']],
    ['engine heap', ['-DES_ENGINE_HEAP', '-Wno-attributes']],
];

describe('each runtime header compiles on its own, with no warning', () => {
    proveHostCC('runtime');
    const cc = findHostCC();
    const dir = mkdtempSync(join(tmpdir(), 'estella-runtime-'));
    for (const [name, header] of HEADERS) {
        for (const [mode, defines] of MODES) {
            it.skipIf(!cc)(`${name}, ${mode}`, () => {
                const src = join(dir, `${name.replace(/\W+/g, '-')}-${mode.replace(/\W+/g, '-')}.c`);
                writeFileSync(src, `${header}\n`);
                const out = spawnSync(cc!, [...CFLAGS, ...compilerFlags(cc!), ...defines,
                    '-Wall', '-Wextra', '-Werror', '-c', '-o', `${src}.o`, src], { encoding: 'utf8' });
                expect(out.status, `${out.stdout}${out.stderr}`).toBe(0);
            });
        }
    }
});

/**
 * The small blocks strings and objects share (ref.h es_small_alloc): a block let go of is given again, and never
 * while something holds it. The differentials build counting what is alive, which keeps what is let go of rather
 * than giving it again, so only a build like this one reaches the pool.
 */
describe('small blocks', () => {
    const cc = findHostCC();
    it.skipIf(!cc)('are given again, to strings and objects alike, never two at once, and their chunks given back when all are', () => {
        const dir = mkdtempSync(join(tmpdir(), 'estella-small-'));
        const src = join(dir, 'small.c');
        writeFileSync(src, `${moduleHeader(null, { strings: true, objects: true })}
#include <stdio.h>
#define N 400
static es_str *strs[N];
static uint64_t *objs[N];
/* Each string of length k % 150, each object of k % 40 fields, all alive at once, each written with its own k. */
static int make(int round) {
    int k, i, bad = 0;
    for (k = 0; k < N; k++) {
        uint32_t len = (uint32_t)((k * 7 + round) % 150);
        uint32_t fields = (uint32_t)((k * 3 + round) % 40);
        strs[k] = es_str_alloc(len);
        for (i = 0; i < (int)len; i++) es_units(strs[k])[i] = (uint16_t)(k + i);
        objs[k] = (uint64_t *)es_obj_alloc(16u + 8u * fields, NULL);
        for (i = 0; i < (int)fields; i++) objs[k][2 + i] = (uint64_t)k * 1000u + (uint64_t)i;
    }
    for (k = 0; k < N; k++) {
        uint32_t len = (uint32_t)((k * 7 + round) % 150);
        uint32_t fields = (uint32_t)((k * 3 + round) % 40);
        if (strs[k]->rc != 1 || strs[k]->len != len) bad++;
        for (i = 0; i < (int)len; i++) if (strs[k]->u[i] != (uint16_t)(k + i)) bad++;
        for (i = 0; i < (int)fields; i++) if (objs[k][2 + i] != (uint64_t)k * 1000u + (uint64_t)i) bad++;
    }
    return bad;
}
int main(void) {
    int round, k, bad = 0;
    uint32_t c;
    for (round = 0; round < 6; round++) {
        bad += make(round);
        /* Let go of in an order unlike the one made in, so each class's blocks come back mixed. */
        for (k = 0; k < N; k++) { es_release(strs[(k * 37) % N]); es_obj_release(objs[(k * 53) % N]); }
    }
    for (c = 0; c < ES_POOL_CLASSES; c++) if (es_pools[c].used != 0u || es_pools[c].made > ES_POOL_KEEP) bad++;
    /* More of one class than are kept: its chunks given back with the last of them, and not before. */
    {
        static es_str *many[3000];
        for (k = 0; k < 3000; k++) many[k] = es_str_alloc(3);
        es_pool *of = &es_pools[(ES_STR_BYTES(3) + 15u) / 16u - 1u];
        for (k = 1; k < 3000; k++) es_release(many[k]);
        if (of->used != 1u || of->made < 3000u || many[0]->len != 3u) bad++;
        es_release(many[0]);
        if (of->used != 0u || of->made != 0u || of->chunks) bad++;
        for (k = 0; k < 3000; k++) { many[k] = es_str_alloc(3); es_units(many[k])[0] = (uint16_t)k; }
        for (k = 0; k < 3000; k++) { if (many[k]->u[0] != (uint16_t)k) bad++; es_release(many[k]); }
    }
    printf("%d\\n", bad);
    return 0;
}
`);
        const exe = join(dir, 'small.exe');
        const built = spawnSync(cc!, [...CFLAGS, ...compilerFlags(cc!), '-Wall', '-Wextra', '-Werror', '-o', exe, src], { encoding: 'utf8' });
        expect(built.status, `${built.stdout}${built.stderr}`).toBe(0);
        const ran = spawnSync(exe, [], { encoding: 'utf8' });
        expect(ran.stdout.trim()).toBe('0');
    });
});

/**
 * On the engine's heap a number's text is made by the engine, in a block of exactly its size: the module copies
 * it into a block of its own and frees the engine's, so none of the engine's blocks joins the small blocks, where
 * the next string or object of its class would write past its end. Built natively, the engine's three imports
 * written here: each block the engine makes for a number is remembered, and none may be found in the pool.
 */
describe('numbers as text on the engine heap', () => {
    const cc = findHostCC();
    it.skipIf(!cc)('are copied into the module\'s own blocks, the engine\'s freed', () => {
        const dir = mkdtempSync(join(tmpdir(), 'estella-numheap-'));
        const src = join(dir, 'numheap.c');
        writeFileSync(src, `#include <stdlib.h>
#include <stdio.h>
#include <stdint.h>
#include <string.h>
static unsigned char es_state_block[4096] __attribute__((aligned(16)));
uintptr_t emscripten_stack_get_base(void) { return (uintptr_t)es_state_block; }
void *es_heap_alloc(size_t n) { return malloc(n); }
static void *engine_made[64];
static int engine_live = 0;
void es_heap_free(void *p) {
    int i;
    for (i = 0; i < 64; i++) if (engine_made[i] == p) { engine_made[i] = NULL; engine_live--; break; }
    free(p);
}
${moduleHeader(null, { strings: true, objects: true })}
/* The engine's Number::toString, its string in a block of exactly its size, as the SDK's loader makes it. */
es_str *es_heap_num_str(double x) {
    char t[32];
    int n = snprintf(t, sizeof t, "%.17g", x), i;
    es_str *s = (es_str *)malloc(sizeof(es_str) + (size_t)n * 2u + 2u);
    s->rc = 1; s->len = (uint32_t)n; s->u = (const uint16_t *)(s + 1);
    for (i = 0; i < n; i++) ((uint16_t *)(s + 1))[i] = (uint16_t)t[i];
    for (i = 0; i < 64; i++) if (!engine_made[i]) { engine_made[i] = s; engine_live++; break; }
    return s;
}
int main(void) {
    int k, bad = 0;
    uint32_t c;
    es_state_runtime_init();
    for (k = 0; k < 2000; k++) {
        es_str *a = es_num_str((double)(k % 97) * 1.25);
        es_str *b = es_concat(a, a);
        if (b->len != 2u * a->len) bad++;
        es_release(a);
        es_release(b);
    }
    /* Every engine block freed, and none waiting in a class of the pool. */
    if (engine_live != 0) bad++;
    for (c = 0; c < ES_POOL_CLASSES; c++) {
        void *p;
        int i;
        for (p = es_pools[c].kept; p; p = *(void **)p) for (i = 0; i < 64; i++) if (engine_made[i] == p) bad++;
    }
    printf("%d\\n", bad);
    return 0;
}
`);
        const exe = join(dir, 'numheap.exe');
        const built = spawnSync(cc!, [...CFLAGS, ...compilerFlags(cc!), '-DES_ENGINE_HEAP', '-Wno-attributes', '-Wall', '-Wextra', '-Werror', '-o', exe, src], { encoding: 'utf8' });
        expect(built.status, `${built.stdout}${built.stderr}`).toBe(0);
        const ran = spawnSync(exe, [], { encoding: 'utf8' });
        expect(ran.stdout.trim(), ran.stderr).toBe('0');
    });
});
