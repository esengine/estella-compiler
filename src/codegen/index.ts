// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    codegen/index.ts
 * @brief   EIR -> C: a module of systems against the SysCtx contract, or a module of plain functions.
 *
 * @details The backend emits C rather than LLVM IR because the LLVM half is a
 *          solved problem someone else maintains, and one C output serves clang
 *          for aarch64 and emcc for wasm at once. What is NOT solved anywhere is
 *          the half above it — EIR, and this lowering.
 *
 *          Two properties are the whole point, and both are visible in the
 *          output rather than asserted about it:
 *
 *          - **Zero calls.** A generated system's only external names are the
 *            static inlines in the runtime header, so the wasm's import section
 *            is empty by construction rather than by trimming.
 *          - **Loads at constant offsets.** Every component field is
 *            `es_f32(base + ES_OFF_Comp_field)`, and the offset came from EHT.
 *            The offsets are macros so a debugger and a reader see the name.
 *
 *          Bit-for-bit agreement with node is a REQUIREMENT, not an aspiration,
 *          because the differential pixel gate compares frames. Three things
 *          here exist only for it: the Math shims (C's library disagrees with
 *          ECMAScript about `round`, `min` and `max` at zero and at ties), the
 *          storage width chosen by the shape rather than by the value, and
 *          `-ffp-contract=off` in CFLAGS — a fused multiply-add is more accurate
 *          than what JS computes, and more accurate is still different.
 *
 *          systems.ts writes a module of systems, functions.ts a module of
 *          functions; the emitter both use is built in layers, which
 *          emitState.ts lists.
 */
export { CFLAGS, WASM_EMPTY_STACK_POINTER, WASM_LINK_FLAGS, WASM_SHARED_MEMORY_FLAGS } from './flags';
export { ADDR_MIX, runtimeHeader } from './abiHeader';
export { cSymbol } from './ctypes';
export { emitC, moduleDeclarations, type CModule, type ModuleDeclaration } from './systems';
export { emitModuleC, moduleHeader, type CFunctionModule } from './functions';
