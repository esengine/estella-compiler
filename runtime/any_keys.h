/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/any_keys.h: A value of any type as a key of a Set or a Map (collection.h), after any.h and collection_keys.h.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). */
static inline es_any es_key_any(es_any k) { return ES_ANY_IS_NUM(k) ? es_any_num(es_key_num(es_any_as_num(k))) : k == ES_ANY_HOLE ? ES_ANY_UNDEF : k; }
static inline uint32_t es_key_any_hash(es_any k) {
    if (ES_ANY_IS_NUM(k)) return es_key_num_hash(es_any_as_num(k));
    if (ES_ANY_TAG(k) == ES_ANY_T_STR) return es_str_hash((es_str *)ES_ANY_PTR(k));
    return (uint32_t)(k >> 48) ^ es_key_ptr_hash(ES_ANY_PTR(k));
}
static inline double es_key_any_place(es_any k) { return ES_ANY_IS_NUM(k) ? es_key_num_place(es_any_as_num(k)) : -1.0; }
