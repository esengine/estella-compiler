/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/string_exports.h: What a caller outside C makes, reads and drops a string with.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). */
/* A string for a caller: made with es_str_make, its units written through
   es_str_data; one a function returns is the caller's, dropped with es_str_drop. */
ES_EXPORT es_str *es_str_make(uint32_t len) { return es_str_alloc(len); }
ES_EXPORT es_str *es_str_undefined(void) { return ES_STR_UNDEF; }
ES_EXPORT es_str *es_str_null(void) { return ES_STR_NULL; }
ES_EXPORT uint16_t *es_str_data(es_str *s) { return es_units(s); }
ES_EXPORT uint32_t es_str_length(es_str *s) { return s->len; }
ES_EXPORT void es_str_drop(es_str *s) { es_release(s); }
