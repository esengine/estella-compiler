/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/buf_exports.h: What a caller outside C makes, reads and drops a typed array with.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). */
/* n elements of kind k (f64, f32, i32, u32, i16, u16, i8, u8, u8c), zero, written through es_buf_data; es_buf_owner is
   the one whose elements it is a part of, NULL for its own; dropped with es_buf_drop. */
ES_EXPORT es_buf *es_buf_make(uint32_t k, uint32_t n) { return es_buf_new((int)k, (double)n); }
ES_EXPORT void *es_buf_data(es_buf *b) { return b->data; }
ES_EXPORT uint32_t es_buf_length(es_buf *b) { return b->len; }
ES_EXPORT es_buf *es_buf_owner(es_buf *b) { return b->owner; }
ES_EXPORT void es_buf_drop(es_buf *b) { es_buf_release(b); }
