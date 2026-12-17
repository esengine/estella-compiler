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
#define ES_MAYBE_UNUSED __attribute__((unused))
#elif defined(_MSC_VER)
#define ES_ALLOC_FN __declspec(noinline) static
#define ES_MAYBE_UNUSED
#else
#define ES_ALLOC_FN static
#define ES_MAYBE_UNUSED
#endif

/* Where memory comes from. A module sharing the engine's WebAssembly memory (ES_ENGINE_HEAP) takes it from
   the engine's allocator, which its loader hands it: an allocator of its own would manage the same bytes. */
#ifdef ES_ENGINE_HEAP
__attribute__((import_module("env"), import_name("es_heap_alloc"))) void *es_heap_alloc(size_t n);
__attribute__((import_module("env"), import_name("es_heap_free"))) void es_heap_free(void *p);
#define ES_FREE(p) es_heap_free(p)
#define ES_OUT_OF_MEMORY() __builtin_trap()
static inline void *es_alloc(size_t n) { void *p = es_heap_alloc(n); if (!p) ES_OUT_OF_MEMORY(); return p; }
/* n bytes for the old's, the first of them kept: the engine's allocator is not asked to resize. */
static inline void *es_regrow(void *p, size_t old, size_t n) {
    void *q = es_alloc(n);
    if (p) { memcpy(q, p, old < n ? old : n); es_heap_free(p); }
    return q;
}
#else
#define ES_FREE(p) free(p)
#define ES_OUT_OF_MEMORY() abort()
static inline void *es_alloc(size_t n) { void *p = malloc(n); if (!p) ES_OUT_OF_MEMORY(); return p; }
static inline void *es_regrow(void *p, size_t old, size_t n) {
    void *q = realloc(p, n);
    (void)old;
    if (!q) ES_OUT_OF_MEMORY();
    return q;
}
#endif

/* A string's head; stringRuntime holds what is done with one. */
typedef struct es_str {
    uint32_t rc;
    uint32_t len;
    const uint16_t *u;
} es_str;

/* A literal's count: never raised, never lowered, never freed. */
#define ES_STR_IMMORTAL 0xFFFFFFFFu

/* What a module keeps beside its functions: what was thrown, and the strings any module may name.
   A module sharing the engine's memory holds no data of its own (its data would sit at an address the
   engine owns): its state is the block its loader puts above its stack, written by es_state_init. */
/* Objects held by reference let go of are kept for the next of their size, up to ES_POOL_KEEP of each:
   most a program lets go of it makes again (see objectRuntime). In 16-byte steps up to 256 bytes. */
#define ES_POOL_CLASSES 16u
#define ES_POOL_KEEP 1024u
typedef struct es_state {
    int thrown;
    const char *thrown_field;
    es_str empty, t, f, undef, undefined_text;
    uint16_t units[18];
    void *pool[ES_POOL_CLASSES];
    uint32_t pooled[ES_POOL_CLASSES];
} es_state;
#ifdef ES_ENGINE_HEAP
uintptr_t emscripten_stack_get_base(void);
#define ES_STATE ((es_state *)emscripten_stack_get_base())
static inline void es_state_runtime_init(void) {
    es_state *st = ES_STATE;
    uint16_t *u = st->units;
    uint32_t i;
    /* Each unit stored as an immediate: a table of them would be data. */
    u[0] = 't'; u[1] = 'r'; u[2] = 'u'; u[3] = 'e';
    u[4] = 'f'; u[5] = 'a'; u[6] = 'l'; u[7] = 's'; u[8] = 'e';
    u[9] = 'u'; u[10] = 'n'; u[11] = 'd'; u[12] = 'e'; u[13] = 'f'; u[14] = 'i'; u[15] = 'n'; u[16] = 'e'; u[17] = 'd';
    st->thrown = 0;
    st->thrown_field = 0;
    for (i = 0; i < ES_POOL_CLASSES; i++) { st->pool[i] = 0; st->pooled[i] = 0; }
    st->empty.rc = st->t.rc = st->f.rc = st->undef.rc = st->undefined_text.rc = ES_STR_IMMORTAL;
    st->empty.len = 0; st->empty.u = st->units;
    st->t.len = 4; st->t.u = st->units;
    st->f.len = 5; st->f.u = st->units + 4;
    st->undef.len = 9; st->undef.u = st->units + 9;
    st->undefined_text.len = 9; st->undefined_text.u = st->units + 9;
}
#define es_thrown (ES_STATE->thrown)
#define es_thrown_field (ES_STATE->thrown_field)
#define es_pool (ES_STATE->pool)
#define es_pooled (ES_STATE->pooled)
#define ES_STR_EMPTY (&ES_STATE->empty)
#define ES_STR_TRUE (&ES_STATE->t)
#define ES_STR_FALSE (&ES_STATE->f)
#define ES_STR_UNDEF (&ES_STATE->undef)
#define ES_STR_UNDEFINED_TEXT (&ES_STATE->undefined_text)
#else
/* Natively each is a static of its own. The strings are const: a compiler that sees their count is immortal
   drops the free a release of one would otherwise hold (and does not warn of it). */
static ES_MAYBE_UNUSED const uint16_t es_static_units[18] = { 't', 'r', 'u', 'e', 'f', 'a', 'l', 's', 'e', 'u', 'n', 'd', 'e', 'f', 'i', 'n', 'e', 'd' };
static ES_MAYBE_UNUSED const es_str es_str_empty_v = { ES_STR_IMMORTAL, 0, es_static_units };
static ES_MAYBE_UNUSED const es_str es_str_true_v = { ES_STR_IMMORTAL, 4, es_static_units };
static ES_MAYBE_UNUSED const es_str es_str_false_v = { ES_STR_IMMORTAL, 5, es_static_units + 4 };
static ES_MAYBE_UNUSED const es_str es_str_undef_v = { ES_STR_IMMORTAL, 9, es_static_units + 9 };
static ES_MAYBE_UNUSED const es_str es_str_undefined_text_v = { ES_STR_IMMORTAL, 9, es_static_units + 9 };
static ES_MAYBE_UNUSED int es_thrown_v = 0;
static ES_MAYBE_UNUSED const char *es_thrown_field_v = "";
static ES_MAYBE_UNUSED void *es_pool_v[ES_POOL_CLASSES];
static ES_MAYBE_UNUSED uint32_t es_pooled_v[ES_POOL_CLASSES];
#define es_thrown es_thrown_v
#define es_thrown_field es_thrown_field_v
#define es_pool es_pool_v
#define es_pooled es_pooled_v
#define ES_STR_EMPTY ((es_str *)(uintptr_t)&es_str_empty_v)
#define ES_STR_TRUE ((es_str *)(uintptr_t)&es_str_true_v)
#define ES_STR_FALSE ((es_str *)(uintptr_t)&es_str_false_v)
#define ES_STR_UNDEF ((es_str *)(uintptr_t)&es_str_undef_v)
#define ES_STR_UNDEFINED_TEXT ((es_str *)(uintptr_t)&es_str_undefined_text_v)
#endif
/* ES_STR_UNDEF is undefined as a string value holds it (an array's element that is not there). Its units are
   "undefined", what JS makes of it wherever it becomes a string, so a join or a search for it needs
   nothing more; compared it is itself only, and its fields throw where the module tests for it. */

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

/* A literal of the module's, wherever its state is: a static of its own, or a part of its state block. */
#define ES_STR_STATIC(s) ((es_str *)(uintptr_t)&(s))

/* String(s): undefined as the string "undefined". */
static inline es_str *es_str_real(es_str *s) { return s == ES_STR_UNDEF ? ES_STR_UNDEFINED_TEXT : s; }

static inline es_str *es_retain(es_str *s) { if (s->rc != ES_STR_IMMORTAL) s->rc++; return s; }
/* GCC, inlining this where s is one of the static strings, may not see that their count is immortal, and
   warns of the free that test keeps it from: a free no static ever reaches. */
#if defined(__GNUC__) && !defined(__clang__)
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wfree-nonheap-object"
#endif
static inline void es_release(es_str *s) {
    /* NULL is a field of an object not yet given its string. */
    if (s && s->rc != ES_STR_IMMORTAL && --s->rc == 0) { ES_REF_FREED(); ES_FREE(s); }
}
#if defined(__GNUC__) && !defined(__clang__)
#pragma GCC diagnostic pop
#endif

/* A statement's own string, released if the statement made it. */
static inline void es_release_made(es_str *s) { if (s) es_release(s); }

/* A new string of len units, its count 1, its units to be written once. */
ES_ALLOC_FN es_str *es_str_alloc(uint32_t len) {
    es_str *s = (es_str *)es_alloc(sizeof(es_str) + (size_t)len * 2u + 2u);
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
static inline es_str *es_num_str(double x) { es_str *s = es_heap_num_str(x); ES_REF_MADE(); return s; }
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
