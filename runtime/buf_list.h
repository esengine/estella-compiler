/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/buf_list.h: A typed array's elements taken from an array of numbers.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). */
/* An array of numbers into b from offset on: a hole is the NaN undefined is as a number. */
static inline void es_buf_set_list(int k, es_buf *b, const es_list *src, double offset) {
    uint32_t at = (uint32_t)es_to_int(offset), i;
    for (i = 0; i < src->len; i++) es_buf_put(k, b->data, at + i, es_is_hole(src->data[i]) ? (double)NAN : src->data[i]);
}
ES_ALLOC_FN es_buf *es_buf_of_list(int k, const es_list *src) {
    es_buf *b = es_buf_new(k, (double)src->len);
    es_buf_set_list(k, b, src, 0.0);
    return b;
}
