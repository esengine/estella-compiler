// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    hostCC.ts
 * @brief   The C compiler that builds for the machine this is running on.
 *
 * @details Two callers want the same answer and must not each have their own:
 *          the differentials, which compile the runtime header and compare bits,
 *          and the AOT build step, which compiles a project's systems into a
 *          library a native host loads into its own process.
 *
 *          clang first because it is what the wasm and aarch64 paths are; gcc is
 *          accepted, and is arguably the better witness — agreeing with a SECOND
 *          implementation of C says more than agreeing with the one the lowering
 *          was written against.
 *
 *          The candidate has to BUILD something, not merely answer `--version`.
 *          emsdk's clang shadows the system one on PATH, reports `Target:
 *          unknown`, and answers `--version` with 0 while refusing every host
 *          compile — so the wrong probe reddens exactly the machines that can
 *          run AOT.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** What a loadable module is called here. The host resolves it by name. */
export function nativeModuleExt(platform: string = process.platform): string {
    if (platform === 'win32') return '.dll';
    return platform === 'darwin' ? '.dylib' : '.so';
}

/**
 * Linking a compiled system into a module a native host loads.
 *
 * `-fPIC` because it is loaded, not linked; nothing else, because the C calls
 * only what `estella_abi.h` defines `static inline` — the module has no
 * undefined symbol to resolve and wants none of libc.
 *
 * Windows takes only `-shared`: a DLL is position-independent by construction,
 * and clang on the MSVC ABI REJECTS `-fPIC` rather than ignoring it.
 */
export function nativeLinkFlags(platform: string = process.platform): readonly string[] {
    return platform === 'win32' ? ['-shared'] : ['-shared', '-fPIC'];
}

/**
 * The host C compiler, or null where this machine has none.
 *
 * Never throws and never installs anything: a machine without one still builds
 * every project that promised nothing, so the refusal belongs to the step that
 * knows whether anything was promised.
 */
export function findHostCC(): string | null {
    // Asked once a PATH: the question is a program built, and callers ask it before each of theirs.
    const path = process.env['PATH'] ?? '';
    let found = HOST_CC.get(path);
    if (found === undefined) {
        found = probeHostCC();
        HOST_CC.set(path, found);
    }
    return found;
}

const HOST_CC = new Map<string, string | null>();

function probeHostCC(): string | null {
    const dir = mkdtempSync(join(tmpdir(), 'estella-cc-'));
    try {
        const src = join(dir, 'probe.c');
        writeFileSync(src, 'int main(void) { return 0; }\n');
        return ['clang', 'gcc', 'cc'].find((cc) => spawnSync(cc, ['-std=c11', '-o', join(dir, `probe-${cc}`), src], { encoding: 'utf8' }).status === 0) ?? null;
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

/**
 * What GCC needs beyond CFLAGS: its range reasoning (GCC 16.1, MinGW-w64) bounds
 * a factor on the false side of `x * y > c` as if a NaN factor could not make
 * the product NaN, and folds later code wrongly; and it folds a subtraction from
 * zero to a negation, which differs at zero. tests/gcc-ranges.test.ts shows each.
 * At CFLAGS' -O2 (and -O3) the pass that does it is VRP; at -O1, which nothing
 * here builds at, the dominator pass does the same, and -fno-tree-dominator-opts
 * would be needed too. That pass is worth keeping: without it, code over objects
 * held by reference ran half again as long.
 */
export const GCC_FLAGS: readonly string[] = [
    '-fno-tree-vrp',
    // GCC 16.1 folds `0.0 - x` to `-x` where it holds x is never -0 (an unsigned converted, a fabs), at every
    // level and with -fsigned-zeros: at x = +0 that is -0 where ECMAScript has +0. Only with rounding not taken
    // as to-nearest does it keep the subtraction.
    '-frounding-math',
    // Under that flag GCC 16.1's count of a loop's passes by trying them (loop_niter_by_eval) takes a division it may
    // not fold for a test that failed, and drops the loop's exit: none are tried.
    '--param=max-iterations-to-track=0',
    // GCC's -O2 vectorises only loops needing no runtime test; clang's -O2, as
    // this, any that pays. Lane by lane, each element is the same number.
    '-fvect-cost-model=dynamic',
];

const FLAVOUR = new Map<string, 'gcc' | 'other'>();

/** The flags `cc` needs beside CFLAGS: GCC_FLAGS for GCC, none for clang or anything else. */
export function compilerFlags(cc: string): readonly string[] {
    let flavour = FLAVOUR.get(cc);
    if (!flavour) {
        const out = spawnSync(cc, ['--version'], { encoding: 'utf8' });
        const text = `${out.stdout ?? ''}${out.stderr ?? ''}`;
        flavour = !/clang/i.test(text) && /(\bgcc\b|GCC|Free Software Foundation)/.test(text) ? 'gcc' : 'other';
        FLAVOUR.set(cc, flavour);
    }
    return flavour === 'gcc' ? GCC_FLAGS : [];
}

const OPENMP = new Map<string, readonly string[]>();

/**
 * What turns on OpenMP for `cc`, so a parallel loop (parallel.ts) runs on
 * several threads: `-fopenmp` where a program built with it runs, else none —
 * the loops then run serially, with the same answers.
 */
export function openmpFlags(cc: string): readonly string[] {
    let flags = OPENMP.get(cc);
    if (!flags) {
        const dir = mkdtempSync(join(tmpdir(), 'estella-omp-'));
        const src = join(dir, 'probe.c');
        const exe = join(dir, `probe${process.platform === 'win32' ? '.exe' : ''}`);
        writeFileSync(src, '#include <omp.h>\nint main(void) { return omp_get_max_threads() > 0 ? 0 : 1; }\n');
        const built = spawnSync(cc, ['-fopenmp', '-o', exe, src], { encoding: 'utf8' });
        flags = built.status === 0 && spawnSync(exe, []).status === 0 ? ['-fopenmp'] : [];
        rmSync(dir, { recursive: true, force: true });
        OPENMP.set(cc, flags);
    }
    return flags;
}

/** How a checkout with no compiler says so, rather than skipping in silence. */
export const NO_HOST_CC = 'ESTELLA_NO_HOST_CC';

/**
 * Prove the machine can compile before a suite claims to have compared
 * anything. The differentials are the only thing holding the C half of the ABI
 * to the TypeScript, so a run either has a compiler or declares that it has
 * none — a skip nobody declared reads exactly like a test that ran.
 */
export function proveHostCC(suite: string): void {
    if (findHostCC()) return;
    if (process.env[NO_HOST_CC] === '1') {
        console.warn(`\n[${suite}] ${NO_HOST_CC}=1 — nothing that needs a C compiler ran.\n`
            + '            This run does not compare the emitted C against the interpreter,\n'
            + '            and does not compile the ABI struct checks.\n');
        return;
    }
    throw new Error(
        'no C compiler on PATH (tried clang, gcc, cc).\n'
        + '  The differentials need one, and skipping them would report a partial run as a\n'
        + `  clean one. Install one, or declare the gap with ${NO_HOST_CC}=1 — which the\n`
        + '  gate runner then counts as something this machine could not answer.');
}
