// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    lang.ts
 * @brief   The language layer alone: a module of plain functions to C.
 *
 * @details No engine needs installing, and nothing here is a component, a query
 *          or a resource. `lowerModule` lowers a program's module-level
 *          functions; `verifyFn` re-proves each; `callFn` is the reference
 *          answer; `emitModuleC` is the C, each export a symbol of its own name.
 *          The ECS dialect (`lowerProgram`, `emitC`, `installEngine`) is built on
 *          the same EIR and is exported from the package root.
 */
export { lowerModule, type ModuleLowering, type ModuleTypes, type Diagnostic } from './frontend';
export { verifyFn, type VerifyError } from './verify';
export { callFn, type FnArg, type FnObject } from './interp';
export { emitModuleC, moduleHeader, CFLAGS, WASM_LINK_FLAGS, type CFunctionModule } from './codegen';
export { findHostCC, proveHostCC } from './hostCC';
export { printFn, type ArrayElem, type EirFn, type EirType, type Expr, type Local, type Stmt, type StructDef } from './eir';
export { uninstallEngine, withAnyEngine } from './engine';
export { build, findEmcc, type BuildOptions, type BuildReport, type BuildTarget } from './build';
export { openmpFlags, compilerFlags } from './hostCC';
