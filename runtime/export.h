/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/export.h: ES_EXPORT: what makes a symbol loadable by name on every platform.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). */
/* A host that LOADS this asks the platform for a symbol by name, and on
   Windows nothing is exported from a DLL unless it says so — the module
   builds, loads, and answers null to every lookup. A wasm link names its
   exports on the command line instead, so this is inert there. */
#if defined(_WIN32)
#define ES_EXPORT __declspec(dllexport)
#elif defined(__GNUC__)
#define ES_EXPORT __attribute__((visibility("default")))
#else
#define ES_EXPORT
#endif
