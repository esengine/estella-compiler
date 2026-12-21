/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/buf.h: Typed arrays a value holds: a length and its elements, or a part of another's.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs).

   A typed array handed to a function and only read or written there is a pointer and a length; one made, kept in a
   field or a variable, or returned is one of these, counted by reference. Its length never changes, so code may
   take its pointer and length once. subarray's is a part of another, which it holds. */

/* ---------------------------------------------------------------------------
   Typed arrays held by reference.
   --------------------------------------------------------------------------- */
typedef struct es_buf {
    uint32_t rc;
    uint32_t len;
    void *data;
    struct es_buf *owner;   /* whose elements these are a part of, or NULL for its own */
} es_buf;

/* The bytes of an element of kind k: f64, f32, i32, u32, i16, u16, i8, u8, u8c (no table: a module sharing the
   engine's memory holds no data). */
static inline size_t es_buf_bytes(int k) { return k == 0 ? 8u : k < 4 ? 4u : k < 6 ? 2u : 1u; }

static inline es_buf *es_buf_retain(es_buf *b) { if (ES_HELD(b)) { ES_LIVE(b->rc); b->rc++; } return b; }
static inline void es_buf_release(es_buf *b) {
    while (ES_HELD(b)) {
        es_buf *owner = b->owner;
        ES_LIVE(b->rc);
        if (--b->rc != 0) return;
        ES_REF_FREED();
        if (!owner && b->data) ES_DISCARD(b->data, b->len);
        ES_DISCARD(b, sizeof(es_buf));
#ifdef ES_REF_COUNT
        b->rc = ES_DEAD;
#endif
        b = owner;
    }
}
static inline void es_buf_release_made(es_buf *b) { es_buf_release(b); }

/* Whether n is a length (ToIndex): one that is not throws a RangeError. */
static inline int es_buf_ok(double n) { n = es_to_int(n); return n >= 0.0 && n <= 4294967295.0; }

/* n elements of kind k, zero. */
ES_ALLOC_FN es_buf *es_buf_new(int k, double n) {
    es_buf *b = (es_buf *)es_alloc(sizeof(es_buf));
    b->rc = 1;
    b->len = (uint32_t)es_to_int(n);
    b->owner = NULL;
    b->data = b->len > 0 ? es_alloc((size_t)b->len * es_buf_bytes(k)) : NULL;
    if (b->data) memset(b->data, 0, (size_t)b->len * es_buf_bytes(k));
    ES_REF_MADE();
    return b;
}

static inline double es_buf_at(int k, const void *p, uint32_t i) {
    switch (k) {
        case 0: return ((const double *)p)[i];
        case 1: return (double)((const float *)p)[i];
        case 2: return (double)((const int32_t *)p)[i];
        case 3: return (double)((const uint32_t *)p)[i];
        case 4: return (double)((const int16_t *)p)[i];
        case 5: return (double)((const uint16_t *)p)[i];
        case 6: return (double)((const int8_t *)p)[i];
        default: return (double)((const uint8_t *)p)[i];
    }
}
static inline void es_buf_put(int k, void *p, uint32_t i, double v) {
    switch (k) {
        case 0: ((double *)p)[i] = v; break;
        case 1: ((float *)p)[i] = (float)v; break;
        case 2: ((int32_t *)p)[i] = es_to_i32(v); break;
        case 3: ((uint32_t *)p)[i] = es_u32(v); break;
        case 4: ((int16_t *)p)[i] = es_i16_bits(es_u32(v)); break;
        case 5: ((uint16_t *)p)[i] = (uint16_t)es_u32(v); break;
        case 6: ((int8_t *)p)[i] = es_i8_bits(es_u32(v)); break;
        case 7: ((uint8_t *)p)[i] = (uint8_t)es_u32(v); break;
        default: ((uint8_t *)p)[i] = es_clamp8(v); break;
    }
}

/* Whether src's elements fit from offset on; set throws a RangeError where they do not. */
static inline int es_buf_fits(const es_buf *b, uint32_t n, double offset) {
    offset = es_to_int(offset);
    return offset >= 0.0 && offset + (double)n <= (double)b->len;
}
/* The elements of src, of kind sk, into b from offset on, as if src were read whole first. */
static inline void es_buf_set(int k, es_buf *b, int sk, const es_buf *src, double offset) {
    uint32_t at = (uint32_t)es_to_int(offset), i, n = src->len;
    size_t size = es_buf_bytes(k), ssize = es_buf_bytes(sk);
    unsigned char *to;
    const unsigned char *from = (const unsigned char *)src->data;
    void *copy = NULL;
    if (n == 0) return;
    to = (unsigned char *)b->data + at * size;
    /* One size and no clamping between: the bits are what a conversion makes. */
    if (k == sk || (size == 1 && ssize == 1 && k != 8) || (k == 8 && sk == 7)) { memmove(to, from, n * size); return; }
    if (!es_disjoint(to, n * size, from, n * ssize)) { copy = es_alloc(n * ssize); memcpy(copy, from, n * ssize); from = (const unsigned char *)copy; }
    for (i = 0; i < n; i++) es_buf_put(k, to, i, es_buf_at(sk, from, i));
    if (copy) ES_FREE(copy);
}
/* A new one of kind k with src's elements. */
ES_ALLOC_FN es_buf *es_buf_copy(int k, int sk, const es_buf *src) {
    es_buf *b = es_buf_new(k, (double)src->len);
    es_buf_set(k, b, sk, src, 0.0);
    return b;
}
static inline es_buf *es_buf_fill(int k, es_buf *b, double v, double from, int hasto, double to) {
    uint32_t i = es_rel_index(from, b->len), end = hasto ? es_rel_index(to, b->len) : b->len;
    for (; i < end; i++) es_buf_put(k, b->data, i, v);
    return b;
}
ES_ALLOC_FN es_buf *es_buf_slice(int k, const es_buf *b, double from, int hasto, double to) {
    uint32_t i = es_rel_index(from, b->len), end = hasto ? es_rel_index(to, b->len) : b->len;
    es_buf *r = es_buf_new(k, end > i ? (double)(end - i) : 0.0);
    if (r->len > 0) memcpy(r->data, (const unsigned char *)b->data + (size_t)i * es_buf_bytes(k), (size_t)r->len * es_buf_bytes(k));
    return r;
}
/* A part of b, its elements b's own. */
ES_ALLOC_FN es_buf *es_buf_sub(int k, es_buf *b, double from, int hasto, double to) {
    uint32_t i = es_rel_index(from, b->len), end = hasto ? es_rel_index(to, b->len) : b->len;
    es_buf *r = (es_buf *)es_alloc(sizeof(es_buf));
    r->rc = 1;
    r->len = end > i ? end - i : 0u;
    r->data = b->data ? (unsigned char *)b->data + (size_t)i * es_buf_bytes(k) : NULL;
    r->owner = es_buf_retain(b->owner ? b->owner : b);
    ES_REF_MADE();
    return r;
}
#define ES_BUF(T, ELEM) \
    static inline double es_bget_##ELEM(const es_buf *b, double i) { return es_ld_##ELEM((const T *)b->data, b->len, i); } \
    static inline double es_bnil_##ELEM(const es_buf *b, double i) { return es_at(i, b->len) ? (double)((const T *)b->data)[(uint32_t)i] : ES_NUM_UNDEF; } \
    static inline void es_bset_##ELEM(es_buf *b, double i, double v) { es_st_##ELEM((T *)b->data, b->len, i, v); }
ES_BUF(double, f64)
ES_BUF(float, f32)
ES_BUF(int32_t, i32)
ES_BUF(uint32_t, u32)
ES_BUF(int16_t, i16)
ES_BUF(uint16_t, u16)
ES_BUF(int8_t, i8)
ES_BUF(uint8_t, u8)
ES_BUF(uint8_t, u8c)
