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
   and none fails for any input but running out of memory.

   One built a piece at a time grows in place: a string nothing else holds is
   added to where it is (es_append), in units kept apart from its head with
   room for as many again. What is only read is no string at all but a span,
   units and how many: a slice, one unit, a number's text. */

/* ---------------------------------------------------------------------------
   Strings. A JS string is UTF-16 code units; so is this. Immutable.
   --------------------------------------------------------------------------- */

/* A literal of the module's, wherever its state is: a static of its own, or a part of its state block. */
#define ES_STR_STATIC(s) ((es_str *)(uintptr_t)&(s))

/* String(s): undefined as the string "undefined", null as "null". */
static inline es_str *es_str_real(es_str *s) { return s == ES_STR_UNDEF ? ES_STR_UNDEFINED_TEXT : s == ES_STR_NULL ? ES_STR_NULL_TEXT : s; }

/* The bytes a string of len units takes: its head, its units and a zero after them. */
#define ES_STR_BYTES(len) (sizeof(es_str) + (size_t)(len) * 2u + 2u)

/* The most units a string has, as V8's. */
#define ES_STR_MOST 536870888u

/* A string that grew (es_append): its head a block for none, its units a block of their own, which starts with how
   many it has room for. */
#define ES_STR_GREW(s) ((s)->u != (const uint16_t *)((s) + 1))
#define ES_ROOM(s) ((uint32_t *)(uintptr_t)(s)->u - 2)
ES_ALLOC_FN void es_str_free_grown(es_str *s) {
    uint32_t *room = ES_ROOM(s);
    ES_DISCARD(room, 8u + (size_t)room[0] * 2u);
#ifndef ES_REF_COUNT
    es_small_free(s, ES_STR_BYTES(0u));
#endif
}
#if defined(__GNUC__) && !defined(__clang__)
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wfree-nonheap-object"
#endif
/* A string let go of: kept for the next of its size (ref.h es_small_alloc), or under ES_REF_COUNT kept as
   ES_DISCARD has it, its head and its units. Out of line under ES_REF_COUNT: inlined where s is a static
   string, GCC sees the write no static ever reaches. */
#ifdef ES_REF_COUNT
ES_ALLOC_FN void es_str_discard(es_str *s) {
    if (ES_STR_GREW(s)) es_str_free_grown(s);
    ES_DISCARD(s, ES_STR_GREW(s) ? sizeof(es_str) : ES_STR_BYTES(s->len));
    s->rc = ES_DEAD;
}
#else
static inline void es_str_discard(es_str *s) {
    if (ES_STR_GREW(s)) es_str_free_grown(s);
    else es_small_free(s, ES_STR_BYTES(s->len));
}
#endif
static inline es_str *es_retain(es_str *s) { ES_LIVE(s->rc); if (s->rc != ES_STR_IMMORTAL) s->rc++; return s; }
/* GCC, inlining this where s is one of the static strings, may not see that their count is immortal, and
   warns of the free that test keeps it from: a free no static ever reaches. */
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

/* n units copied: a few one by one, as most pieces are. */
static inline void es_copy_units(uint16_t *to, const uint16_t *from, uint32_t n) {
    uint32_t i;
    if (n > 16u) { memcpy(to, from, (size_t)n * 2u); return; }
    for (i = 0; i < n; i++) to[i] = from[i];
}

/* The string of one unit: one of ASCII is made once and kept. */
ES_ALLOC_FN es_str *es_unit_make(uint16_t c) {
    es_str *s;
    if (c >= 128u) { s = es_str_alloc(1u); es_units(s)[0] = c; return s; }
    s = (es_str *)es_alloc(ES_STR_BYTES(1u));
    s->rc = ES_STR_IMMORTAL;
    s->len = 1u;
    s->u = (const uint16_t *)(s + 1);
    es_units(s)[0] = c;
    es_unit[c] = s;
    return s;
}
static inline es_str *es_unit_str(uint16_t c) { return c < 128u && es_unit[c] ? es_unit[c] : es_unit_make(c); }

/* ---- Spans: a string's units where they are, or in a buffer of the statement's ---- */
typedef struct es_span { const uint16_t *u; uint32_t len; } es_span;
/* undefined and null, where a span is compared: longer than any string. */
#define ES_SPAN_NULL 0xFFFFFFFEu
#define ES_SPAN_UNDEF 0xFFFFFFFFu
static inline es_span es_span_units(const uint16_t *u, uint32_t len) { es_span r; r.u = u; r.len = len; return r; }
/* A string's, undefined and null as their texts; and as themselves. */
static inline es_span es_span_of(es_str *s) { return es_span_units(s->u, s->len); }
static inline es_span es_span_val(es_str *s) { return es_span_units(s->u, s == ES_STR_UNDEF ? ES_SPAN_UNDEF : s == ES_STR_NULL ? ES_SPAN_NULL : s->len); }
static inline es_span es_span_shown(es_span a) { return a.len == ES_SPAN_UNDEF ? es_span_of(ES_STR_UNDEFINED_TEXT) : a.len == ES_SPAN_NULL ? es_span_of(ES_STR_NULL_TEXT) : a; }
static inline es_span es_span_num(double x, uint16_t *b) { return es_span_units(b, es_num_units(x, b)); }
/* s[i]: undefined where there is no such unit. */
static inline es_span es_span_at(es_span s, int64_t i) { return (uint64_t)i < (uint64_t)s.len ? es_span_units(s.u + i, 1u) : es_span_units(s.u, ES_SPAN_UNDEF); }
static inline es_span es_span_at_num(es_span s, double i) {
    return i >= 0.0 && i < (double)s.len && i == trunc(i) ? es_span_units(s.u + (uint32_t)i, 1u) : es_span_units(s.u, ES_SPAN_UNDEF);
}
/* A string of a span's units, or nothing. */
static inline es_str *es_span_str(es_span a) {
    es_str *s;
    if (a.len >= ES_SPAN_NULL) return a.len == ES_SPAN_UNDEF ? ES_STR_UNDEF : ES_STR_NULL;
    if (a.len == 0u) return ES_STR_EMPTY;
    if (a.len == 1u) return es_unit_str(a.u[0]);
    s = es_str_alloc(a.len);
    es_copy_units(es_units(s), a.u, a.len);
    return s;
}

static inline es_str *es_num_str(double x) { uint16_t b[ES_NUM_UNITS]; return es_span_str(es_span_num(x, b)); }

/* n spans one after another, in one string. */
static inline uint32_t es_spans_len(uint32_t len, const es_span *p, uint32_t n) {
    uint64_t all = len;
    uint32_t i;
    for (i = 0; i < n; i++) all += p[i].len;
    if (all > ES_STR_MOST) ES_OUT_OF_MEMORY();
    return (uint32_t)all;
}
static inline void es_spans_copy(uint16_t *to, const es_span *p, uint32_t n) {
    uint32_t i;
    for (i = 0; i < n; i++) { es_copy_units(to, p[i].u, p[i].len); to += p[i].len; }
}
ES_ALLOC_FN es_str *es_join(const es_span *p, uint32_t n) {
    uint32_t len = es_spans_len(0u, p, n);
    es_str *s;
    if (len == 0u) return ES_STR_EMPTY;
    s = es_str_alloc(len);
    es_spans_copy(es_units(s), p, n);
    return s;
}
/* a and n spans after it, the count held of a taken: a itself, added to, when nothing else holds it. The spans may be
   of a's own units. */
#define ES_GROWS_FROM 64u
ES_ALLOC_FN es_str *es_append(es_str *a, const es_span *p, uint32_t n) {
    es_str *from = es_str_real(a), *s = a;
    uint32_t was = from->len, len = es_spans_len(was, p, n);
    ES_LIVE(a->rc);
    if (len == was) { if (from != a) { es_release(a); return es_retain(from); } return a; }
    if (a->rc == 1u) {
        /* A small block is as long as its class: what is left of it is room. */
        size_t have = ES_STR_BYTES(was);
        uint32_t cap = ES_STR_GREW(a) ? ES_ROOM(a)[0] : have <= ES_POOL_CLASSES * 16u ? (uint32_t)((((have + 15u) & ~(size_t)15u) - sizeof(es_str)) / 2u) - 1u : was;
        if (len <= cap) {
            es_spans_copy(es_units(a) + was, p, n);
            a->len = len;
            return a;
        }
        if (len >= ES_GROWS_FROM) {
            uint32_t *room;
            uint16_t *u;
            cap = len > ES_STR_MOST / 2u ? ES_STR_MOST : len * 2u;
            room = (uint32_t *)es_alloc(8u + (size_t)cap * 2u);
            room[0] = cap;
            u = (uint16_t *)(room + 2);
            memcpy(u, from->u, (size_t)was * 2u);
            es_spans_copy(u + was, p, n);
            if (ES_STR_GREW(a)) { uint32_t *old = ES_ROOM(a); ES_DISCARD(old, 8u + (size_t)old[0] * 2u); }
            else { s = es_str_alloc(0u); es_release(a); }
            s->u = u;
            s->len = len;
            return s;
        }
    }
    s = es_str_alloc(len);
    es_copy_units(es_units(s), from->u, was);
    es_spans_copy(es_units(s) + was, p, n);
    es_release(a);
    return s;
}
static inline es_str *es_concat(es_str *a, es_str *b) {
    es_span p[2];
    if (a->len == 0) return es_retain(es_str_real(b));
    if (b->len == 0) return es_retain(es_str_real(a));
    p[0] = es_span_of(a);
    p[1] = es_span_of(b);
    return es_join(p, 2u);
}

/* Units [from, to) of s, a new string unless it is all of s or none. */
/* Out of line: inlined into charAt of a literal, GCC follows a path no call takes and warns of a read past it. */
ES_ALLOC_FN es_str *es_sub(es_str *s, uint32_t from, uint32_t to) {
    /* Callers clamp to len already; said again here, the compiler sees no copy past the end. */
    if (to > s->len) to = s->len;
    if (from >= to) return ES_STR_EMPTY;
    if (from == 0 && to == s->len) return es_retain(s);
    return es_span_str(es_span_units(s->u + from, to - from));
}

static inline es_str *es_bool_str(int b) { return b ? ES_STR_TRUE : ES_STR_FALSE; }

/* String.fromCharCode: each ToUint16, written at u. */
static inline es_span es_span_codes(uint16_t *u, const double *v, uint32_t n) {
    uint32_t i;
    for (i = 0; i < n; i++) u[i] = (uint16_t)es_u32(v[i]);
    return es_span_units(u, n);
}
/* Out of line: inlined, a compiler follows v (a statement's own array) into the allocation and warns of a dangling pointer. */
ES_ALLOC_FN es_str *es_from_codes(const double *v, uint32_t n) {
    es_str *s;
    if (n == 1u) return es_unit_str((uint16_t)es_u32(v[0]));
    s = es_str_alloc(n);
    (void)es_span_codes(es_units(s), v, n);
    return s;
}

static inline double es_str_len(es_str *s) { return (double)s->len; }

static inline double es_char_code_at(es_span s, double pos) {
    double p = es_to_int(pos);
    return p < 0.0 || p >= (double)s.len ? (double)NAN : (double)s.u[(uint32_t)p];
}
/* The unit at a whole-number i: NaN outside. */
static inline double es_code_at(es_span s, int64_t i) { return (uint64_t)i < (uint64_t)s.len ? (double)s.u[i] : (double)NAN; }
static inline es_span es_span_char(es_span s, double pos) {
    double p = es_to_int(pos);
    return p < 0.0 || p >= (double)s.len ? es_span_units(s.u, 0u) : es_span_units(s.u + (uint32_t)p, 1u);
}

/* The units of [from, to) that s has. */
static inline es_span es_span_sub(es_span s, uint32_t from, uint32_t to) { return from < to ? es_span_units(s.u + from, to - from) : es_span_units(s.u, 0u); }
static inline es_span es_span_slice(es_span s, double start, int hasEnd, double end) {
    double len = (double)s.len, a = es_to_int(start), b = hasEnd ? es_to_int(end) : len;
    return es_span_sub(s, es_clamp_len(a < 0.0 ? len + a : a, s.len), es_clamp_len(b < 0.0 ? len + b : b, s.len));
}
static inline es_span es_span_substring(es_span s, double start, int hasEnd, double end) {
    uint32_t a = es_clamp_len(es_to_int(start), s.len);
    uint32_t b = hasEnd ? es_clamp_len(es_to_int(end), s.len) : s.len;
    return a < b ? es_span_sub(s, a, b) : es_span_sub(s, b, a);
}
static inline es_str *es_slice(es_str *s, double start, int hasEnd, double end) {
    es_span r = es_span_slice(es_span_of(s), start, hasEnd, end);
    uint32_t from = (uint32_t)(r.u - s->u);
    return es_sub(s, from, from + r.len);
}
static inline es_str *es_substring(es_str *s, double start, int hasEnd, double end) {
    es_span r = es_span_substring(es_span_of(s), start, hasEnd, end);
    uint32_t from = (uint32_t)(r.u - s->u);
    return es_sub(s, from, from + r.len);
}

/* Whether n units at a and at b are the same. A short run unit by unit, as most of a program's words are:
   memcmp's call costs more than the compare. */
static inline int es_units_eq(const uint16_t *a, const uint16_t *b, uint32_t n) {
    uint32_t i;
    if (n > 16u) return memcmp(a, b, (size_t)n * 2u) == 0;
    for (i = 0; i < n; i++) if (a[i] != b[i]) return 0;
    return 1;
}

static inline int es_match_at(es_span s, es_span t, uint32_t at) {
    return at + t.len <= s.len && es_units_eq(s.u + at, t.u, t.len);
}
static inline double es_index_of(es_span s, es_span t, int hasPos, double pos) {
    uint32_t i = es_clamp_len(hasPos ? es_to_int(pos) : 0.0, s.len), last;
    const uint16_t *u = s.u;
    if (t.len == 0u) return (double)i;
    if (t.len > s.len) return -1.0;
    for (last = s.len - t.len; i <= last; i++) if (u[i] == t.u[0] && es_units_eq(u + i, t.u, t.len)) return (double)i;
    return -1.0;
}
static inline double es_last_index_of(es_span s, es_span t, int hasPos, double pos) {
    double p = hasPos && pos == pos ? es_to_int(pos) : (double)INFINITY;
    uint32_t i = es_clamp_len(p, s.len);
    for (;; i--) {
        if (es_match_at(s, t, i)) return (double)i;
        if (i == 0) return -1.0;
    }
}
static inline int es_starts_with(es_span s, es_span t, int hasPos, double pos) {
    return es_match_at(s, t, es_clamp_len(hasPos ? es_to_int(pos) : 0.0, s.len));
}
static inline int es_ends_with(es_span s, es_span t, int hasEnd, double end) {
    uint32_t e = hasEnd ? es_clamp_len(es_to_int(end), s.len) : s.len;
    return t.len <= e && es_match_at(s, t, e - t.len);
}

/* By code unit, as JS compares strings: -1, 0 or 1. */
static inline int es_span_cmp(es_span a, es_span b) {
    uint32_t n = a.len < b.len ? a.len : b.len, i;
    for (i = 0; i < n; i++) if (a.u[i] != b.u[i]) return a.u[i] < b.u[i] ? -1 : 1;
    return a.len < b.len ? -1 : a.len > b.len ? 1 : 0;
}
static inline int es_span_eq(es_span a, es_span b) { return a.len == b.len && (a.len >= ES_SPAN_NULL || es_units_eq(a.u, b.u, a.len)); }
/* < <= > >= of what is there; nothing against anything is false every way. */
#define ES_SPAN_BOTH(a, b) ((a).len < ES_SPAN_NULL && (b).len < ES_SPAN_NULL)
static inline int es_span_lt(es_span a, es_span b) { return ES_SPAN_BOTH(a, b) && es_span_cmp(a, b) < 0; }
static inline int es_span_le(es_span a, es_span b) { return ES_SPAN_BOTH(a, b) && es_span_cmp(a, b) <= 0; }
static inline int es_span_gt(es_span a, es_span b) { return ES_SPAN_BOTH(a, b) && es_span_cmp(a, b) > 0; }
static inline int es_span_ge(es_span a, es_span b) { return ES_SPAN_BOTH(a, b) && es_span_cmp(a, b) >= 0; }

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
static inline int es_str_lt(es_str *a, es_str *b) { return es_span_lt(es_span_val(a), es_span_val(b)); }
static inline int es_str_le(es_str *a, es_str *b) { return es_span_le(es_span_val(a), es_span_val(b)); }
static inline int es_str_gt(es_str *a, es_str *b) { return es_span_gt(es_span_val(a), es_span_val(b)); }
static inline int es_str_ge(es_str *a, es_str *b) { return es_span_ge(es_span_val(a), es_span_val(b)); }

/* The array index a string is, written as JS writes one ("7", not "07"), or -1: collection.h ES_CL_KEY_PLACE. */
static inline double es_key_str_place(es_str *s) {
    double v = 0.0;
    uint32_t i;
    if (s->len == 0u || s->len > 10u || (s->len > 1u && es_units(s)[0] == '0')) return -1.0;
    for (i = 0; i < s->len; i++) { uint16_t u = es_units(s)[i]; if (u < '0' || u > '9') return -1.0; v = v * 10.0 + (double)(u - '0'); }
    return v < 4294967295.0 ? v : -1.0;
}
