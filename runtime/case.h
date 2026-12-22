/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/case.h: toUpperCase and toLowerCase, in a module that uses one.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs).

   ASCII is done here. What else there is, C with no JS beside it looks up (case_tables.h); a WebAssembly module asks
   its loader's JS, which has the tables: ES_JS_CASE, or a module sharing the engine's memory (ES_ENGINE_HEAP), which
   may hold no data. */
#if defined(ES_ENGINE_HEAP)
/* The string of these units in the other case, written onto the engine's heap as a string of count 1. */
__attribute__((import_module("env"), import_name("es_heap_case"))) es_str *es_heap_case(const uint16_t *u, uint32_t n, int upper);
static inline es_str *es_case_other(es_span s, int upper) {
    es_str *h = es_heap_case(s.u, s.len, upper), *r = es_span_str(es_span_of(h));
    ES_FREE(h);
    return r;
}
#elif defined(ES_JS_CASE)
/* The same, a string of the module's own making. */
__attribute__((import_module("env"), import_name("es_js_case"))) es_str *es_js_case(const uint16_t *u, uint32_t n, int upper);
static inline es_str *es_case_other(es_span s, int upper) { return es_js_case(s.u, s.len, upper); }
#else
/* The code point at i, and how many units it is: a surrogate with no other is itself. */
static inline uint32_t es_point_at(es_span s, uint32_t i, uint32_t *n) {
    uint32_t c = s.u[i];
    *n = 1u;
    if ((c & 0xFC00u) == 0xD800u && i + 1u < s.len && (s.u[i + 1u] & 0xFC00u) == 0xDC00u) {
        *n = 2u;
        c = 0x10000u + ((c & 0x3FFu) << 10) + (s.u[i + 1u] & 0x3FFu);
    }
    return c;
}
/* The part c has in the rule of a last sigma (es_cased). */
static uint32_t es_cased_part(uint32_t c) {
    uint32_t a = 0u, b = ES_CASED_TURNS;
    while (a < b) { uint32_t m = (a + b) / 2u; if (es_cased[m] >> 2 <= c) a = m + 1u; else b = m; }
    return a == 0u ? 0u : es_cased[a - 1u] & 3u;
}
/* Whether the sigma at i ends its word: a letter before it, past what is looked past, and none after. */
static int es_last_sigma(es_span s, uint32_t i) {
    uint32_t at = i, n, part = 0u;
    while (at > 0u) {
        uint32_t c = s.u[--at];
        if ((c & 0xFC00u) == 0xDC00u && at > 0u && (s.u[at - 1u] & 0xFC00u) == 0xD800u) c = es_point_at(s, --at, &n);
        part = es_cased_part(c);
        if (part != 2u) break;
    }
    if (part != 1u) return 0;
    for (at = i + 1u, part = 0u; at < s.len; at += n) {
        part = es_cased_part(es_point_at(s, at, &n));
        if (part != 2u) break;
    }
    return part != 1u;
}
/* What the code point at *i becomes, at out: how many units, *i moved past it. */
static uint32_t es_case_point(es_span s, uint32_t *i, int upper, uint16_t *out) {
    uint32_t n, c = es_point_at(s, *i, &n), low = c & 0xFFFFu, a, b, from, k;
    const uint16_t (*runs)[4] = upper ? es_upper : es_lower;
    uint32_t second = upper ? ES_UPPER_FIRST : ES_LOWER_FIRST;
    if (c == 0x3A3u && !upper) { out[0] = es_last_sigma(s, *i) ? 0x3C2u : 0x3C3u; *i += n; return 1u; }
    *i += n;
    if (c == 0x130u && !upper) { out[0] = 0x69u; out[1] = 0x307u; return 2u; }
    if (upper && c < 0x10000u) {
        for (a = 0u, b = ES_UPPER_MANY; a < b;) { uint32_t m = (a + b) / 2u; if (es_upper_many[m][0] < c) a = m + 1u; else b = m; }
        if (a < ES_UPPER_MANY && es_upper_many[a][0] == c) {
            for (k = 0u; k < 3u && es_upper_many[a][k + 1u]; k++) out[k] = es_upper_many[a][k + 1u];
            return k;
        }
    }
    from = a = c < 0x10000u ? 0u : second;
    b = c < 0x10000u || c >= 0x20000u ? second : upper ? ES_UPPER_RUNS : ES_LOWER_RUNS;
    while (a < b) { uint32_t m = (a + b) / 2u; if (runs[m][0] <= low) a = m + 1u; else b = m; }
    if (a > from) {
        const uint16_t *r = runs[a - 1u];
        uint32_t off = low - r[0];
        if (off % r[2] == 0u && off / r[2] < r[1]) low = (low + r[3]) & 0xFFFFu;
    }
    if (n == 1u) { out[0] = (uint16_t)low; return 1u; }
    c = (c & ~0xFFFFu) - 0x10000u + low;
    out[0] = (uint16_t)(0xD800u + (c >> 10));
    out[1] = (uint16_t)(0xDC00u + (c & 0x3FFu));
    return 2u;
}
ES_ALLOC_FN es_str *es_case_other(es_span s, int upper) {
    uint16_t out[3];
    uint32_t i, len = 0u;
    es_str *r;
    uint16_t *u;
    for (i = 0u; i < s.len;) len += es_case_point(s, &i, upper, out);
    if (len > ES_STR_MOST) ES_OUT_OF_MEMORY();
    r = es_str_alloc(len);
    u = es_units(r);
    for (i = 0u; i < s.len;) { uint32_t j, k = es_case_point(s, &i, upper, out); for (j = 0u; j < k && j < 3u; j++) *u++ = out[j]; }
    return r;
}
#endif

/* Of four units, each below 128, the bit 32 of every one of the 26 letters from `from`: what tells its two cases apart. */
static inline uint64_t es_letters(uint64_t x, uint32_t from) {
    const uint64_t each = 0x0001000100010001ull;
    /* Bit 7 of each: at or past the first letter, and not past the last. No sum leaves its sixteen bits. */
    return (((x + each * (128u - from)) & ~(x + each * (102u - from))) & (each * 128u)) >> 2;
}
/* The units of s in the other case; `whole` a string that is all of s, or NULL: what is so already is itself. */
ES_ALLOC_FN es_str *es_case(es_span s, es_str *whole, int upper) {
    uint32_t i, from = upper ? 'a' : 'A', fours = s.len & ~3u;
    uint64_t past = 0u, letters = 0u, x;
    es_str *r;
    uint16_t *u;
    for (i = 0u; i < fours; i += 4u) { memcpy(&x, s.u + i, 8); past |= x & 0xFF80FF80FF80FF80ull; letters |= es_letters(x, from); }
    /* A sum past sixteen bits is of a unit past 127, which is looked at first. */
    for (; i < s.len; i++) { past |= s.u[i] & 0xFF80u; letters |= (uint32_t)(s.u[i] - from) < 26u; }
    if (past) return es_case_other(s, upper);
    if (!letters) return whole ? es_retain(whole) : es_span_str(s);
    if (s.len == 1u) return es_unit_str((uint16_t)(s.u[0] ^ 32u));
    r = es_str_alloc(s.len);
    u = es_units(r);
    for (i = 0u; i < fours; i += 4u) { memcpy(&x, s.u + i, 8); x ^= es_letters(x, from); memcpy(u + i, &x, 8); }
    for (; i < s.len; i++) u[i] = (uint16_t)(s.u[i] ^ ((uint32_t)(s.u[i] - from) < 26u ? 32u : 0u));
    return r;
}
static inline es_str *es_str_case(es_str *s, int upper) { return es_case(es_span_of(s), s, upper); }
