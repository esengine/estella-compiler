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
/* The last n bytes of its units' room, an ASCII unit each, spread over it: a write is never past what is yet to be read. */
ES_EXPORT void es_str_widen(es_str *s) {
    uint16_t *u = es_units(s);
    const uint8_t *b = (const uint8_t *)u + s->len;
    uint32_t i = 0;
    /* Four at a time: their bytes moved apart in one word. */
    for (; i + 4u <= s->len; i += 4u) {
        uint32_t four;
        uint64_t x;
        memcpy(&four, b + i, 4);
        x = four;
        x = (x | (x << 16)) & 0x0000FFFF0000FFFFull;
        x = (x | (x << 8)) & 0x00FF00FF00FF00FFull;
        memcpy(u + i, &x, 8);
    }
    for (; i < s->len; i++) u[i] = b[i];
}
ES_EXPORT uint32_t es_str_length(es_str *s) { return s->len; }
ES_EXPORT void es_str_drop(es_str *s) { es_release(s); }
