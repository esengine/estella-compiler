/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/thrown_exports.h: How a caller outside C learns that a call threw, and of which field.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). */
/* What the last call threw, taken so the next starts clear: 0 for nothing, 1 a field of undefined read, 2 one
   written (object.h es_throw); and the field, by its number in the module's table of thrown names, which is
   beside the module: es_thrown_name in a module of functions, the manifest's throwNames for a module of systems.
   A function of the module and a system both leave a throw here, the system having handed over what it wrote. */
ES_EXPORT int es_take_thrown(void) { int t = es_thrown; es_thrown = 0; return t; }
ES_EXPORT uint32_t es_thrown_field_id(void) { return es_thrown_field; }
