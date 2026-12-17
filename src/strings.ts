// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    strings.ts
 * @brief   The C a module function's strings run on.
 *
 * @details A string is UTF-16 code units, as a JS string is, so length,
 *          charCodeAt, slicing and comparison are by code unit and a lone
 *          surrogate is kept. It is immutable and counted by reference: a
 *          literal is a static object whose count is never touched. Every
 *          operation is the one ECMAScript specifies, index rules included,
 *          and none fails for any input but running out of memory.
 */

/** What strings and arrays share: their count of live objects, and ECMAScript's index rules. */
export function refRuntime(): string {
    return `
/* ---------------------------------------------------------------------------
   Values counted by reference: strings and arrays. A function's own are
   released by the time it returns, a parameter is borrowed, one returned is
   the caller's.
   --------------------------------------------------------------------------- */
#include <stdio.h>
#include <stdlib.h>

/* ES_REF_COUNT keeps the objects alive in es_ref_live: a test that ends at 0 leaks none. */
#ifdef ES_REF_COUNT
extern long es_ref_live;
#define ES_REF_MADE() (++es_ref_live)
#define ES_REF_FREED() (--es_ref_live)
#else
#define ES_REF_MADE() ((void)0)
#define ES_REF_FREED() ((void)0)
#endif

/* Out of line: a compiler that follows a fresh block into every caller
   cannot always see each part written before it is read, and warns. */
#if defined(__GNUC__) || defined(__clang__)
#define ES_ALLOC_FN __attribute__((noinline, unused)) static
#elif defined(_MSC_VER)
#define ES_ALLOC_FN __declspec(noinline) static
#else
#define ES_ALLOC_FN static
#endif

/* ToIntegerOrInfinity: NaN is 0, a fraction truncates, -0 is 0. */
static inline double es_to_int(double x) {
    if (x != x) return 0.0;
    x = trunc(x);
    return x == 0.0 ? 0.0 : x;
}
static inline uint32_t es_clamp_len(double x, uint32_t len) {
    return x <= 0.0 ? 0u : x >= (double)len ? len : (uint32_t)x;
}
/* Whether k is an array index (a whole number below 2^32 - 1, -0 the index 0), and which. */
static inline int es_index_key(double k, uint32_t *i) {
    if (!(k >= 0.0 && k <= 4294967294.0) || k != trunc(k)) return 0;
    *i = (uint32_t)k;
    return 1;
}
/* slice's and fill's start or end: from the end when negative, then within [0, len]. */
static inline uint32_t es_rel_index(double x, uint32_t len) {
    double r = es_to_int(x);
    return es_clamp_len(r < 0.0 ? (double)len + r : r, len);
}
`;
}

/** The string runtime, written into the header of a module that uses strings. */
export function stringRuntime(): string {
    return `
/* ---------------------------------------------------------------------------
   Strings. A JS string is UTF-16 code units; so is this. Immutable.
   --------------------------------------------------------------------------- */

typedef struct es_str {
    uint32_t rc;
    uint32_t len;
    const uint16_t *u;
} es_str;

/* A literal's count: never raised, never lowered, never freed. */
#define ES_STR_IMMORTAL 0xFFFFFFFFu


/* Static strings are const: never written, and a compiler that sees their
   count is immortal drops the free a release of one would otherwise hold. */
static const uint16_t es_no_units[1] = { 0 };
static const es_str es_str_empty = { ES_STR_IMMORTAL, 0, es_no_units };
static const uint16_t es_true_units[4] = { 't', 'r', 'u', 'e' };
static const es_str es_str_true = { ES_STR_IMMORTAL, 4, es_true_units };
static const uint16_t es_false_units[5] = { 'f', 'a', 'l', 's', 'e' };
static const es_str es_str_false = { ES_STR_IMMORTAL, 5, es_false_units };
#define ES_STR_STATIC(s) ((es_str *)(uintptr_t)&(s))

/* undefined, as a string value holds it (an array's element that is not there). Its units are
   "undefined", what JS makes of it wherever it becomes a string, so a join or a search for it needs
   nothing more; compared it is itself only, and its fields throw where the module tests for it. */
static const uint16_t es_undef_units[9] = { 'u', 'n', 'd', 'e', 'f', 'i', 'n', 'e', 'd' };
static const es_str es_str_undef = { ES_STR_IMMORTAL, 9, es_undef_units };
static const es_str es_str_undefined_text = { ES_STR_IMMORTAL, 9, es_undef_units };
#define ES_STR_UNDEF ES_STR_STATIC(es_str_undef)
/* String(s): undefined as the string "undefined". */
static inline es_str *es_str_real(es_str *s) { return s == ES_STR_UNDEF ? ES_STR_STATIC(es_str_undefined_text) : s; }

static inline es_str *es_retain(es_str *s) { if (s->rc != ES_STR_IMMORTAL) s->rc++; return s; }
static inline void es_release(es_str *s) {
    /* NULL is a field of an object not yet given its string. */
    if (s && s->rc != ES_STR_IMMORTAL && --s->rc == 0) { ES_REF_FREED(); free(s); }
}

/* A statement's own string, released if the statement made it. */
static inline void es_release_made(es_str *s) { if (s) es_release(s); }

/* A new string of len units, its count 1, its units to be written once. */
ES_ALLOC_FN es_str *es_str_alloc(uint32_t len) {
    es_str *s = (es_str *)malloc(sizeof(es_str) + (size_t)len * 2u + 2u);
    if (!s) abort();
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
    if (from >= to) return ES_STR_STATIC(es_str_empty);
    if (from == 0 && to == s->len) return es_retain(s);
    r = es_str_alloc(to - from);
    memcpy(es_units(r), s->u + from, (size_t)(to - from) * 2u);
    return r;
}

static inline es_str *es_bool_str(int b) { return b ? ES_STR_STATIC(es_str_true) : ES_STR_STATIC(es_str_false); }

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
    if (p < 0.0 || p >= (double)s->len) return ES_STR_STATIC(es_str_empty);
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

static inline int es_match_at(es_str *s, es_str *t, uint32_t at) {
    return at + t->len <= s->len && memcmp(s->u + at, t->u, (size_t)t->len * 2u) == 0;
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
static inline int es_str_eq(es_str *a, es_str *b) {
    if (a == ES_STR_UNDEF || b == ES_STR_UNDEF) return a == b;
    return a == b || (a->len == b->len && memcmp(a->u, b->u, (size_t)a->len * 2u) == 0);
}
/* < <= > >=: undefined against anything is NaN against it, false every way. */
static inline int es_str_lt(es_str *a, es_str *b) { return a != ES_STR_UNDEF && b != ES_STR_UNDEF && es_str_cmp(a, b) < 0; }
static inline int es_str_le(es_str *a, es_str *b) { return a != ES_STR_UNDEF && b != ES_STR_UNDEF && es_str_cmp(a, b) <= 0; }
static inline int es_str_gt(es_str *a, es_str *b) { return a != ES_STR_UNDEF && b != ES_STR_UNDEF && es_str_cmp(a, b) > 0; }
static inline int es_str_ge(es_str *a, es_str *b) { return a != ES_STR_UNDEF && b != ES_STR_UNDEF && es_str_cmp(a, b) >= 0; }
`;
}

/** The exported half: what a caller outside C (or in it) makes, reads and drops a string with. */
export const STRING_EXPORTS = `/* A string for a caller: made with es_str_make, its units written through
   es_str_data; one a function returns is the caller's, dropped with es_str_drop. */
ES_EXPORT es_str *es_str_make(uint32_t len) { return es_str_alloc(len); }
ES_EXPORT es_str *es_str_undefined(void) { return ES_STR_UNDEF; }
ES_EXPORT uint16_t *es_str_data(es_str *s) { return es_units(s); }
ES_EXPORT uint32_t es_str_length(es_str *s) { return s->len; }
ES_EXPORT void es_str_drop(es_str *s) { es_release(s); }`;

export const STRING_DECLS = `ES_EXPORT es_str *es_str_make(uint32_t len);
ES_EXPORT es_str *es_str_undefined(void);
ES_EXPORT uint16_t *es_str_data(es_str *s);
ES_EXPORT uint32_t es_str_length(es_str *s);
ES_EXPORT void es_str_drop(es_str *s);`;
