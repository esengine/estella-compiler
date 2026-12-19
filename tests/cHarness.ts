// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    cHarness.ts
 * @brief   Builds emitted C into an executable and runs one frame of it over an
 *          ABI image, for the differentials that compare it with the interpreter.
 */
import { expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    CFLAGS, compilerFlags, findHostCC, flushCommands, materialize, planFor, type AbiMemory, type CModule, type EirSystem,
} from '../src/index';

const CC = findHostCC();

/** The harness: linear memory in on stdin, linear memory out on stdout. */
const MAIN_C = `/* Test scaffolding, not compiler output. */
#include <stdio.h>
#include <stdlib.h>
#if defined(_WIN32)
#include <io.h>
#include <fcntl.h>
#endif
#include "estella_abi.h"

#if defined(ES_ADDR_BASE)
unsigned char *es_memory;
#endif

void ES_ENTRY(es_addr_t ctx);
#if !defined(ES_ADDR_BASE) && defined(ES_APPENDS)
void es_records_free(es_addr_t buf);
#endif
#if defined(ES_THROWS)
int es_take_thrown(void);
uint32_t es_thrown_field_id(void);
#endif

static unsigned char *img;

#if !defined(ES_ADDR_BASE)
static uint32_t rd32(uint32_t off) { uint32_t v; memcpy(&v, img + off, 4); return v; }

/*
 * The other address model: the image carries a ctx of OFFSETS, and this rebuilds
 * it out of real pointers. Every write the system makes still lands inside the
 * image, which is what makes the two models comparable byte for byte.
 */
static es_addr_t at(uint32_t off) { return (es_addr_t)(uintptr_t)(img + off); }

/* The host's parallel-for, as a test wants it: ranges of three rows, the last
   first, so a body that leans on the order of its rows answers wrong. */
static void es_test_parallel(void *job, uint32_t count, es_row_body body) {
    uint32_t hi = count;
    while (hi > 0) {
        uint32_t lo = hi > 3u ? hi - 3u : 0u;
        body(job, lo, hi);
        hi = lo;
    }
}

static es_addr_t relocate(uint32_t ctxOff, int nq, const int *comps, int nres) {
    static EsSysCtx c;
    EsQueryRows *qs = (EsQueryRows *)calloc((size_t)(nq > 0 ? nq : 1), sizeof(EsQueryRows));
    es_addr_t *res = (es_addr_t *)calloc((size_t)(nres > 0 ? nres : 1), sizeof(es_addr_t));
    uint32_t qOff = rd32(ctxOff);
    uint32_t rOff = rd32(ctxOff + 4u);
    int k, j;
    for (k = 0; k < nq; ++k) {
        uint32_t rowsOff = rd32(qOff + (uint32_t)(k * 2) * 4u);
        uint32_t count = rd32(qOff + (uint32_t)(k * 2 + 1) * 4u);
        uint32_t stride = (uint32_t)comps[k] + 1u;
        uint32_t n = count * stride, i;
        es_addr_t *rows = (es_addr_t *)calloc(n > 0 ? n : 1, sizeof(es_addr_t));
        for (i = 0; i < n; ++i) {
            uint32_t w = rd32(rowsOff + i * 4u);
            /* Slot 0 of a row is an entity id, not an address. */
            rows[i] = (i % stride == 0u) ? (es_addr_t)w : at(w);
        }
        qs[k].rows = (es_addr_t)(uintptr_t)rows;
        qs[k].count = count;
    }
    for (j = 0; j < nres; ++j) res[j] = at(rd32(rOff + (uint32_t)j * 4u));
    c.queries = (es_addr_t)(uintptr_t)qs;
    c.resources = (es_addr_t)(uintptr_t)res;
    c.cmdBuf = at(rd32(ctxOff + 8u));
    c.cmdCap = rd32(ctxOff + 12u);
    c.cmdCount = at(rd32(ctxOff + 16u));
    c.events = 0;
    c.parallel = (es_addr_t)(uintptr_t)&es_test_parallel;
    return (es_addr_t)(uintptr_t)&c;
}
#endif

int main(int argc, char **argv) {
    long n;
    uint32_t ctxOff;
    int nq, nres, i;
    int comps[16];
    if (argc < 5) { fprintf(stderr, "usage: run <bytes> <ctx> <nres> <nq> [comps...]\\n"); return 2; }
    n = strtol(argv[1], NULL, 10);
    ctxOff = (uint32_t)strtoul(argv[2], NULL, 10);
    nres = (int)strtol(argv[3], NULL, 10);
    nq = (int)strtol(argv[4], NULL, 10);
    if (nq > 16 || argc < 5 + nq) { fprintf(stderr, "too many queries\\n"); return 6; }
    for (i = 0; i < nq; ++i) comps[i] = (int)strtol(argv[5 + i], NULL, 10);
    img = (unsigned char *)malloc((size_t)n);
    if (!img) return 3;
#if defined(_WIN32)
    /* Text mode would insert a 0x0d before every 0x0a in the image. */
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    if (fread(img, 1, (size_t)n, stdin) != (size_t)n) return 4;
#if defined(ES_ADDR_BASE)
    es_memory = img;
    (void)nres; (void)nq; (void)comps;
    ES_ENTRY((es_addr_t)ctxOff);
#else
    {
        EsSysCtx *c = (EsSysCtx *)(uintptr_t)relocate(ctxOff, nq, comps, nres);
#if defined(ES_APPENDS)
        es_addr_t mine = c->cmdBuf;
        uint32_t cap = (uint32_t)c->cmdCap;
#endif
        ES_ENTRY((es_addr_t)(uintptr_t)c);
#if defined(ES_APPENDS)
        /* Commands past the host's buffer, read from the one the system grew, on stderr, and that buffer handed
           back: the first cap of them are in the host's own, written before it grew. */
        if (c->cmdBuf != mine) {
            const EsCmd *grown = (const EsCmd *)ES_PTR(c->cmdBuf);
            uint32_t total = *(const uint32_t *)ES_PTR(c->cmdCount), k;
            for (k = cap; k < total; ++k) fprintf(stderr, "ES_SPILL %u %u\\n", (unsigned)grown[k].kind, (unsigned)grown[k].a);
            es_records_free(c->cmdBuf);
        }
#endif
    }
#endif
    if (fwrite(img, 1, (size_t)n, stdout) != (size_t)n) return 5;
#if defined(ES_THROWS)
    /* What the call threw, if anything: on stderr, the image being stdout. */
    {
        int t = es_take_thrown();
        if (t) fprintf(stderr, "ES_THROWN %d %u\\n", t, (unsigned)es_thrown_field_id());
    }
#endif
#if defined(ES_REF_COUNT)
    /* The values counted by reference still alive: what the call made and did not let go of. */
    {
        extern long es_ref_live;
        fprintf(stderr, "ES_LIVE %ld\\n", es_ref_live);
    }
#endif
    return 0;
}
`;

/**
 * One executable per system. The entry symbol is a -D so main is shared, and so
 * is the address model: `offset` is a host that owns one block (a wasm2c
 * deployment), `pointer` is one that hands over real addresses (the C++
 * engine). Same generated source, compiled twice.
 */
export type Addressing = 'offset' | 'pointer';

export function build(dir: string, cModule: CModule, symbol: string, how: Addressing = 'offset', counted = false): string {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'estella_abi.h'), cModule.header);
    writeFileSync(join(dir, 'estella_offsets.h'), cModule.offsets);
    writeFileSync(join(dir, 'systems.c'), cModule.source);
    writeFileSync(join(dir, 'main.c'), MAIN_C);
    const exe = join(dir, `${symbol}${process.platform === 'win32' ? '.exe' : ''}`);
    const out = spawnSync(CC!, [
        ...CFLAGS, ...compilerFlags(CC!), '-Wall', '-Wextra',
        ...(how === 'offset' ? ['-DES_ADDR_BASE'] : ['-DES_PARALLEL_MIN_ROWS=0']),
        ...(cModule.symbols.includes('es_take_thrown') ? ['-DES_THROWS'] : []),
        ...(cModule.symbols.includes('es_records_free') ? ['-DES_APPENDS'] : []),
        `-DES_ENTRY=${symbol}`,
        ...(counted ? ['-DES_REF_COUNT'] : []),
        '-o', exe,
        join(dir, 'main.c'), join(dir, 'systems.c'),
        '-lm',
    ], { encoding: 'utf8' });
    if (out.status !== 0) throw new Error(`${CC} failed:\n${out.stderr}`);
    // A warning in generated code is a warning nobody will ever read, so the bar
    // is zero rather than "none that matter".
    expect(out.stderr.trim(), 'the generated C must compile without a warning').toBe('');
    return exe;
}

/** After a frame of an executable built `counted`: the values counted by reference it left alive. */
export let lastLive: number | null = null;

/** What a call threw: 1 a field of undefined read, 2 one written, and the field by its number in `throwNames`. */
export interface CThrown { readonly kind: number; readonly field: number }

/** One frame of the system's C over `mem`, commands flushed; what it threw, if it did, after what it wrote. */
export function frameOfC(exe: string, mem: AbiMemory, sys: EirSystem): CThrown | null {
    const plan = planFor(sys);
    const call = materialize(mem, plan);
    const image = Buffer.from(mem.buffer);
    // The shape of the ctx, which a pointer-addressing host needs in order to
    // rebuild it. A real host knows this from the system it is calling.
    const shape = [
        String(plan.resources.length),
        String(plan.queries.length),
        ...plan.queries.map((q) => String(q.length)),
    ];
    const run = spawnSync(exe, [String(image.length), String(call.ctx), ...shape], {
        input: image,
        maxBuffer: image.length * 2 + (1 << 16),
    });
    expect(run.status, String(run.stderr)).toBe(0);
    const out = run.stdout;
    expect(out.length, 'the harness returned a different image').toBe(image.length);
    image.set(out);
    // The commands a pointer host read from the buffer the system grew.
    for (const m of String(run.stderr).matchAll(/ES_SPILL (\d+) (\d+)/g)) call.spill.commands.push([Number(m[1]), Number(m[2]), 0, 0]);
    flushCommands(mem, call);
    const live = /ES_LIVE (-?\d+)/.exec(String(run.stderr));
    lastLive = live ? Number(live[1]) : null;
    const thrown = /ES_THROWN (\d+) (\d+)/.exec(String(run.stderr));
    return thrown ? { kind: Number(thrown[1]), field: Number(thrown[2]) } : null;
}

