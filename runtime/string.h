/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/string.h: Strings: UTF-16 code units, counted, immutable, with JS's operations.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs).

   A string is UTF-16 code units, as a JS string is, so length,
   charCodeAt, slicing and comparison are by code unit and a lone
   surrogate is kept. It is immutable and counted by reference: a
   literal is a static object whose count is never touched. Every
   operation is the one ECMAScript specifies, index rules included,
   and none fails for any input but running out of memory. */

/* ---------------------------------------------------------------------------
   Strings. A JS string is UTF-16 code units; so is this. Immutable.
   --------------------------------------------------------------------------- */

/* A literal of the module's, wherever its state is: a static of its own, or a part of its state block. */
#define ES_STR_STATIC(s) ((es_str *)(uintptr_t)&(s))

/* String(s): undefined as the string "undefined", null as "null". */
static inline es_str *es_str_real(es_str *s) { return s == ES_STR_UNDEF ? ES_STR_UNDEFINED_TEXT : s == ES_STR_NULL ? ES_STR_NULL_TEXT : s; }

/* The bytes a string of len units takes: its head, its units and a zero after them. */
#define ES_STR_BYTES(len) (sizeof(es_str) + (size_t)(len) * 2u + 2u)

/* A string let go of: kept for the next of its size (ref.h es_small_alloc), or under ES_REF_COUNT kept as
   ES_DISCARD has it, its head and its units. Out of line under ES_REF_COUNT: inlined where s is a static
   string, GCC sees the write no static ever reaches. */
#ifdef ES_REF_COUNT
ES_ALLOC_FN void es_str_discard(es_str *s) {
    ES_DISCARD(s, ES_STR_BYTES(s->len));
    s->rc = ES_DEAD;
}
#else
#define es_str_discard(s) es_small_free((s), ES_STR_BYTES((s)->len))
#endif
static inline es_str *es_retain(es_str *s) { ES_LIVE(s->rc); if (s->rc != ES_STR_IMMORTAL) s->rc++; return s; }
/* GCC, inlining this where s is one of the static strings, may not see that their count is immortal, and
   warns of the free that test keeps it from: a free no static ever reaches. */
#if defined(__GNUC__) && !defined(__clang__)
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wfree-nonheap-object"
#endif
static inline void es_release(es_str *s) {
    /* NULL is a field of an object not yet given its string. */
    if (s) ES_LIVE(s->rc);
    if (s && s->rc != ES_STR_IMMORTAL && --s->rc == 0) { ES_REF_FREED(); es_str_discard(s); }
}
#if defined(__GNUC__) && !defined(__clang__)
#pragma GCC diagnostic pop
#endif

/* A statement's own string, released if the statement made it. */
static inline void es_release_made(es_str *s) { if (s) es_release(s); }

/* A new string of len units, its count 1, its units to be written once. */
ES_ALLOC_FN es_str *es_str_alloc(uint32_t len) {
    es_str *s = (es_str *)es_small_alloc(ES_STR_BYTES(len));
    s->rc = 1;
    s->len = len;
    s->u = (const uint16_t *)(s + 1);
    ES_REF_MADE();
    return s;
}
static inline uint16_t *es_units(es_str *s) { return (uint16_t *)(uintptr_t)s->u; }

static inline es_str *es_ascii(const char *c, uint32_t n) {
    es_str *s = es_str_alloc(n);
    uint16_t *u = es_units(s);
    uint32_t i;
    for (i = 0; i < n; i++) u[i] = (uint16_t)(unsigned char)c[i];
    return s;
}

static inline es_str *es_concat(es_str *a, es_str *b) {
    es_str *s;
    if (a->len == 0) return es_retain(es_str_real(b));
    if (b->len == 0) return es_retain(es_str_real(a));
    s = es_str_alloc(a->len + b->len);
    memcpy(es_units(s), a->u, (size_t)a->len * 2u);
    memcpy(es_units(s) + a->len, b->u, (size_t)b->len * 2u);
    return s;
}

/* Units [from, to) of s, a new string unless it is all of s or none. */
/* Out of line: inlined into charAt of a literal, GCC follows a path no call takes and warns of a read past it. */
ES_ALLOC_FN es_str *es_sub(es_str *s, uint32_t from, uint32_t to) {
    es_str *r;
    /* Callers clamp to len already; said again here, the compiler sees no copy past the end. */
    if (to > s->len) to = s->len;
    if (from >= to) return ES_STR_EMPTY;
    if (from == 0 && to == s->len) return es_retain(s);
    r = es_str_alloc(to - from);
    memcpy(es_units(r), s->u + from, (size_t)(to - from) * 2u);
    return r;
}

static inline es_str *es_bool_str(int b) { return b ? ES_STR_TRUE : ES_STR_FALSE; }

#ifdef ES_ENGINE_HEAP
/* Number::toString by the engine's JS (String(x)), written onto the engine's heap as a string of count 1: printf
   and strtod, and the text NaN and Infinity, are data a module sharing the engine's memory may not hold. */
__attribute__((import_module("env"), import_name("es_heap_num_str"))) es_str *es_heap_num_str(double x);
/* Copied into a string of the module's own making, the engine's block freed: a string let go of goes back to the
   module's small blocks (es_small_free), which only a block es_small_alloc gave may join, as its class's size. */
static inline es_str *es_num_str(double x) {
    es_str *h = es_heap_num_str(x);
    es_str *s = es_str_alloc(h->len);
    memcpy(es_units(s), h->u, (size_t)h->len * 2u);
    ES_FREE(h);
    return s;
}
#else
/* Number::toString: the fewest digits that read back as x, the nearest of
   them; then JS's plain, fraction or exponent form. At each precision printf
   gives the nearest digits. When those do not read back, one step up or down
   in the last digit still may: x = 2^-24 is a tie at 16 digits, printf rounds
   it to the even ...062, and only ...063 reads back. */
static inline int es_digits_back(unsigned long long d, int e10, double m) {
    char b[40];
    snprintf(b, sizeof b, "%llue%d", d, e10);
    return strtod(b, NULL) == m;
}
static inline es_str *es_num_str(double x) {
    char buf[64], digits[24], out[48];
    int nd = 0, p, i, k, n, e;
    uint32_t o = 0;
    double m;
    if (x != x) return es_ascii("NaN", 3);
    if (x == 0.0) return es_ascii("0", 1);
    if (isinf(x)) return x > 0 ? es_ascii("Infinity", 8) : es_ascii("-Infinity", 9);
    /* A whole number below 2^53 is written as its digits: JS takes no exponent below 1e21, and every one of
       those digits is needed to read it back. No search for the fewest. */
    if (x == trunc(x) && x > -9007199254740992.0 && x < 9007199254740992.0) {
        uint64_t v = x < 0 ? (uint64_t)(-x) : (uint64_t)x, w;
        uint32_t nd = 0, len, j;
        es_str *s;
        uint16_t *u;
        for (w = v; w > 0; w /= 10u) nd++;
        len = nd + (x < 0 ? 1u : 0u);
        s = es_str_alloc(len);
        u = es_units(s);
        if (x < 0) u[0] = '-';
        for (j = len; nd > 0; nd--, v /= 10u) u[--j] = (uint16_t)('0' + (unsigned)(v % 10u));
        return s;
    }
    m = x < 0 ? -x : x;
    for (p = 1; p <= 17; p++) {
        unsigned long long d = 0, lo = 1;
        snprintf(buf, sizeof buf, "%.*e", p - 1, m);
        if (strtod(buf, NULL) == m) {
            for (i = 0; buf[i] && buf[i] != 'e'; i++) if (buf[i] >= '0' && buf[i] <= '9') digits[nd++] = buf[i];
            e = atoi(buf + i + 1);
            break;
        }
        for (i = 0; buf[i] && buf[i] != 'e'; i++) if (buf[i] >= '0' && buf[i] <= '9') d = d * 10u + (unsigned)(buf[i] - '0');
        e = atoi(buf + i + 1);
        for (i = 1; i < p; i++) lo *= 10u;
        /* d has p digits, d * 10^(e-p+1) the value; its neighbours, kept at p digits. */
        if (es_digits_back(d + 1u, e - p + 1, m)) d += 1u;
        else if (d > 1u && es_digits_back(d - 1u, e - p + 1, m)) d -= 1u;
        else continue;
        /* A step past 9...9 is one digit more (10...0), a step under 10...0 one less (9...9). */
        if (d >= lo * 10u) e += 1;
        else if (d < lo) e -= 1;
        {
            char t[24];
            int n2 = snprintf(t, sizeof t, "%llu", d);
            for (i = 0; i < n2; i++) digits[nd++] = t[i];
            while (nd > 1 && digits[nd - 1] == '0') nd--;
        }
        break;
    }
    k = nd;
    n = e + 1;
    if (x < 0) out[o++] = '-';
    if (k <= n && n <= 21) {
        for (i = 0; i < k; i++) out[o++] = digits[i];
        for (i = 0; i < n - k; i++) out[o++] = '0';
    } else if (0 < n && n <= 21) {
        for (i = 0; i < n; i++) out[o++] = digits[i];
        out[o++] = '.';
        for (i = n; i < k; i++) out[o++] = digits[i];
    } else if (-6 < n && n <= 0) {
        out[o++] = '0';
        out[o++] = '.';
        for (i = 0; i < -n; i++) out[o++] = '0';
        for (i = 0; i < k; i++) out[o++] = digits[i];
    } else {
        int ex = n - 1;
        char eb[8];
        int el = 0;
        out[o++] = digits[0];
        if (k > 1) {
            out[o++] = '.';
            for (i = 1; i < k; i++) out[o++] = digits[i];
        }
        out[o++] = 'e';
        out[o++] = ex < 0 ? '-' : '+';
        if (ex < 0) ex = -ex;
        do { eb[el++] = (char)('0' + ex % 10); ex /= 10; } while (ex > 0);
        while (el > 0) out[o++] = eb[--el];
    }
    return es_ascii(out, o);
}
#endif

/* String.fromCharCode: each ToUint16. Out of line: inlined, a compiler follows v (a statement's own
   array) into the allocation and warns of a dangling pointer. */
ES_ALLOC_FN es_str *es_from_codes(const double *v, uint32_t n) {
    es_str *s = es_str_alloc(n);
    uint16_t *u = es_units(s);
    uint32_t i;
    for (i = 0; i < n; i++) u[i] = (uint16_t)es_u32(v[i]);
    return s;
}


static inline double es_str_len(es_str *s) { return (double)s->len; }

static inline double es_char_code_at(es_str *s, double pos) {
    double p = es_to_int(pos);
    return p < 0.0 || p >= (double)s->len ? (double)NAN : (double)s->u[(uint32_t)p];
}
static inline es_str *es_char_at(es_str *s, double pos) {
    double p = es_to_int(pos);
    if (p < 0.0 || p >= (double)s->len) return ES_STR_EMPTY;
    return es_sub(s, (uint32_t)p, (uint32_t)p + 1u);
}

static inline es_str *es_slice(es_str *s, double start, int hasEnd, double end) {
    double len = (double)s->len, a = es_to_int(start), b = hasEnd ? es_to_int(end) : len;
    uint32_t from = es_clamp_len(a < 0.0 ? len + a : a, s->len);
    uint32_t to = es_clamp_len(b < 0.0 ? len + b : b, s->len);
    return es_sub(s, from, to);
}
static inline es_str *es_substring(es_str *s, double start, int hasEnd, double end) {
    uint32_t a = es_clamp_len(es_to_int(start), s->len);
    uint32_t b = hasEnd ? es_clamp_len(es_to_int(end), s->len) : s->len;
    return a < b ? es_sub(s, a, b) : es_sub(s, b, a);
}

/* Whether n units at a and at b are the same. A short run unit by unit, as most of a program's words are:
   memcmp's call costs more than the compare. */
static inline int es_units_eq(const uint16_t *a, const uint16_t *b, uint32_t n) {
    uint32_t i;
    if (n > 16u) return memcmp(a, b, (size_t)n * 2u) == 0;
    for (i = 0; i < n; i++) if (a[i] != b[i]) return 0;
    return 1;
}

static inline int es_match_at(es_str *s, es_str *t, uint32_t at) {
    return at + t->len <= s->len && es_units_eq(s->u + at, t->u, t->len);
}
static inline double es_index_of(es_str *s, es_str *t, int hasPos, double pos) {
    uint32_t i = es_clamp_len(hasPos ? es_to_int(pos) : 0.0, s->len);
    for (; i + t->len <= s->len; i++) if (es_match_at(s, t, i)) return (double)i;
    return -1.0;
}
static inline double es_last_index_of(es_str *s, es_str *t, int hasPos, double pos) {
    double p = hasPos && pos == pos ? es_to_int(pos) : (double)INFINITY;
    uint32_t i = es_clamp_len(p, s->len);
    for (;; i--) {
        if (es_match_at(s, t, i)) return (double)i;
        if (i == 0) return -1.0;
    }
}
static inline int es_starts_with(es_str *s, es_str *t, int hasPos, double pos) {
    return es_match_at(s, t, es_clamp_len(hasPos ? es_to_int(pos) : 0.0, s->len));
}
static inline int es_ends_with(es_str *s, es_str *t, int hasEnd, double end) {
    uint32_t e = hasEnd ? es_clamp_len(es_to_int(end), s->len) : s->len;
    return t->len <= e && es_match_at(s, t, e - t->len);
}

/* By code unit, as JS compares strings: -1, 0 or 1. */
static inline int es_str_cmp(es_str *a, es_str *b) {
    uint32_t n = a->len < b->len ? a->len : b->len, i;
    for (i = 0; i < n; i++) if (a->u[i] != b->u[i]) return a->u[i] < b->u[i] ? -1 : 1;
    return a->len < b->len ? -1 : a->len > b->len ? 1 : 0;
}
/* A string's hash, as a Set or a Map keys it: equal strings equal (es_str_eq), undefined one of its own. */
static inline uint32_t es_str_hash(es_str *s) {
    uint32_t h = 2166136261u, i;
    const uint16_t *u;
    if (s == ES_STR_UNDEF) return 0x9e3779b9u;
    if (s == ES_STR_NULL) return 0x7f4a7c15u;
    u = es_units(s);
    for (i = 0; i < s->len; i++) { h ^= u[i]; h *= 16777619u; }
    return h;
}
static inline int es_str_eq(es_str *a, es_str *b) {
    if (es_str_nil(a) || es_str_nil(b)) return a == b;
    /* Each test its own return: written as one || and &&, GCC lays the common case (lengths differ) out slower. */
    if (a == b) return 1;
    if (a->len != b->len) return 0;
    return es_units_eq(a->u, b->u, a->len);
}
/* < <= > >=: undefined against anything is NaN against it, false every way. */
static inline int es_str_lt(es_str *a, es_str *b) { return a != ES_STR_UNDEF && b != ES_STR_UNDEF && es_str_cmp(a, b) < 0; }
static inline int es_str_le(es_str *a, es_str *b) { return a != ES_STR_UNDEF && b != ES_STR_UNDEF && es_str_cmp(a, b) <= 0; }
static inline int es_str_gt(es_str *a, es_str *b) { return a != ES_STR_UNDEF && b != ES_STR_UNDEF && es_str_cmp(a, b) > 0; }
static inline int es_str_ge(es_str *a, es_str *b) { return a != ES_STR_UNDEF && b != ES_STR_UNDEF && es_str_cmp(a, b) >= 0; }

/* The array index a string is, written as JS writes one ("7", not "07"), or -1: collection.h ES_CL_KEY_PLACE. */
static inline double es_key_str_place(es_str *s) {
    double v = 0.0;
    uint32_t i;
    if (s->len == 0u || s->len > 10u || (s->len > 1u && es_units(s)[0] == '0')) return -1.0;
    for (i = 0; i < s->len; i++) { uint16_t u = es_units(s)[i]; if (u < '0' || u > '9') return -1.0; v = v * 10.0 + (double)(u - '0'); }
    return v < 4294967295.0 ? v : -1.0;
}
