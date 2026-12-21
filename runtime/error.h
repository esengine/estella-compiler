/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/error.h: A value the program throws, and what a fault of the language's own says (object.h es_throw).
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). */

/* What was thrown where es_thrown is 7: held here, its count taken by the one that catches it. */
static ES_MAYBE_UNUSED es_any es_thrown_any = ES_ANY_UNDEF;
static inline void es_throw_any(es_any v) {
    es_any old = es_thrown_any;
    es_thrown_any = v;
    es_any_release(old);
    es_throw(7, 0u);
}

/* A C string, in UTF-8, as a string. */
ES_ALLOC_FN es_str *es_str_utf8(const char *a, const char *b, const char *c) {
    const char *part[3];
    uint32_t n = 0u, k, pass;
    es_str *out = NULL;
    part[0] = a; part[1] = b; part[2] = c;
    for (pass = 0; pass < 2; pass++) {
        n = 0u;
        for (k = 0; k < 3; k++) {
            const unsigned char *p = (const unsigned char *)part[k];
            while (*p) {
                uint32_t u = *p++;
                if (u >= 0xF0u) { u = (u & 7u) << 18; u |= (uint32_t)(p[0] & 63) << 12 | (uint32_t)(p[1] & 63) << 6 | (uint32_t)(p[2] & 63); p += 3; }
                else if (u >= 0xE0u) { u = (u & 15u) << 12; u |= (uint32_t)(p[0] & 63) << 6 | (uint32_t)(p[1] & 63); p += 2; }
                else if (u >= 0xC0u) { u = (u & 31u) << 6; u |= (uint32_t)(p[0] & 63); p += 1; }
                if (u >= 0x10000u) {
                    if (out) { es_units(out)[n] = (uint16_t)(0xD800u + ((u - 0x10000u) >> 10)); es_units(out)[n + 1u] = (uint16_t)(0xDC00u + ((u - 0x10000u) & 0x3FFu)); }
                    n += 2u;
                } else {
                    if (out) es_units(out)[n] = (uint16_t)u;
                    n++;
                }
            }
        }
        if (!out) out = es_str_alloc(n);
    }
    return out;
}
/* The message JS gives for a fault: 1 a field of undefined read, 2 written, 3 and 4 of null, 5 and 6 a typed array's. */
ES_ALLOC_FN es_str *es_fault_text(int kind, const char *name) {
    if (kind == 5) return es_str_utf8("Invalid typed array length", "", "");
    if (kind == 6) return es_str_utf8("offset is out of bounds", "", "");
    return es_str_utf8(kind == 1 ? "Cannot read properties of undefined (reading '" : kind == 2 ? "Cannot set properties of undefined (setting '"
        : kind == 3 ? "Cannot read properties of null (reading '" : "Cannot set properties of null (setting '", name, "')");
}
