// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    codegen/flags.ts
 * @brief   How the C the backend writes must be compiled and linked.
 */

/**
 * Flags the generated C must be compiled with. Not advice: `-ffp-contract=off`
 * is load-bearing, and a build that omits it will disagree with the interpreter
 * in the last bit of a multiply-add and be very hard to explain.
 */
export const CFLAGS: readonly string[] = [
    '-std=c11', '-O2', '-ffp-contract=off', '-fexcess-precision=standard',
];

/**
 * What linking one of these into a wasm module takes. Load-bearing, not taste:
 * the module owns no memory and has no entry, and the memory it is handed is
 * the ENGINE's — which grows, so one declaring a smaller maximum does not run
 * slower, it fails to instantiate with a LinkError.
 */
export const WASM_LINK_FLAGS: readonly string[] = [
    '--no-entry', '-sSTANDALONE_WASM', '-sIMPORTED_MEMORY',
    '-sALLOW_MEMORY_GROWTH=1', '-sERROR_ON_UNDEFINED_SYMBOLS=1',
    // Its memory from the engine's allocator, and its runtime's state in a block its loader gives it: the
    // memory is the engine's, so the module may own no part of it (see the language runtime's es_alloc and es_state).
    '-DES_ENGINE_HEAP',
    // Where its linker would place statics and its stack, said rather than defaulted: the stack pointer starts at
    // their sum exactly when the module has no statics, which is what a build checks after linking.
    `-sGLOBAL_BASE=${1024}`, `-sSTACK_SIZE=${65536}`,
];

/** What the stack pointer of a module linked with WASM_LINK_FLAGS starts at when it holds no static of its own. */
export const WASM_EMPTY_STACK_POINTER = 1024 + 65536;

/** Import a shared engine heap without linking in a second pthread runtime. */
export const WASM_SHARED_MEMORY_FLAGS: readonly string[] = ['-matomics', '-mbulk-memory', '-Wl,--shared-memory'];
