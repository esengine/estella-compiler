/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/list_exports.h: What a caller outside C makes, reads and drops an array of numbers with.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). */
/* An array for a caller: made with es_list_alloc (n elements to write through
   es_list_data, a hole as es_hole's bits), its keys beside read through
   es_list_prop_key / _value; one a function returns is the caller's, dropped with es_list_drop. */
ES_EXPORT es_list *es_list_alloc(uint32_t n) { es_list *l = es_list_new(n); es_list_grow(l, n); return l; }
ES_EXPORT double *es_list_data(es_list *l) { return l->data; }
ES_EXPORT uint32_t es_list_size(es_list *l) { return l->len; }
ES_EXPORT uint32_t es_list_props(es_list *l) { return l->nprops; }
ES_EXPORT double es_list_prop_key(es_list *l, uint32_t j) { return l->props[j].key; }
ES_EXPORT double es_list_prop_value(es_list *l, uint32_t j) { return l->props[j].value; }
ES_EXPORT void es_list_drop(es_list *l) { es_list_release(l); }
