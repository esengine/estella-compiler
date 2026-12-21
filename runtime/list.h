/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/list.h: Arrays of numbers: a length, the elements below it, holes, and the keys that are not indices.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs).

   A JS array, as JS keeps one: a length, the elements below it (a
   hole where nothing was written), and beside them the keys that are
   not indices (`a[-1]`, `a[1.5]`, `a[2 ** 32]`), in the order they
   were first written. Counted by reference, and written through
   whichever name holds it. A hole is one NaN bit pattern no number
   stored here has: a stored NaN is made the canonical one first. */

/* ---------------------------------------------------------------------------
   Arrays of numbers: a length, the elements below it, holes, and the keys
   that are not indices beside them.
   --------------------------------------------------------------------------- */
/* A hole's bits, high and low words: one NaN pattern no stored number has (es_elem makes every NaN the canonical
   one). The wrapper writes and reads the same two words (runtime.ts HOLE_HI, HOLE_LO; a test holds them equal). */
#define ES_HOLE_HI 0x7ff80000u
#define ES_HOLE_LO 0x00000badu

typedef struct es_prop { double key; double value; } es_prop;

typedef struct es_list {
    uint32_t rc;
    uint32_t len;        /* JS's length */
    uint32_t cap;        /* elements data holds */
    uint32_t nprops;
    uint32_t capprops;
    double *data;
    es_prop *props;      /* keys that are not indices, first written first */
} es_list;

static inline double es_hole(void) {
    uint64_t u = ((uint64_t)ES_HOLE_HI << 32) | ES_HOLE_LO;
    double d;
    memcpy(&d, &u, 8);
    return d;
}
static inline int es_is_hole(double v) {
    uint64_t u;
    memcpy(&u, &v, 8);
    return u == (((uint64_t)ES_HOLE_HI << 32) | ES_HOLE_LO);
}
/* A number as stored: any NaN the canonical one, so none is taken for a hole. */
static inline double es_elem(double v) { return v != v ? (double)NAN : v; }

ES_ALLOC_FN es_list *es_list_new(uint32_t cap) {
    es_list *l = (es_list *)es_alloc(sizeof(es_list));
    l->rc = 1;
    l->len = 0;
    l->cap = cap;
    l->nprops = 0;
    l->capprops = 0;
    l->data = cap > 0 ? (double *)es_alloc((size_t)cap * sizeof(double)) : NULL;
    l->props = NULL;
    ES_REF_MADE();
    return l;
}

static inline es_list *es_list_retain(es_list *l) { if (ES_HELD(l)) { ES_LIVE(l->rc); l->rc++; } return l; }
static inline void es_list_release(es_list *l) {
    if (!ES_HELD(l)) return;
    ES_LIVE(l->rc);
    if (--l->rc == 0) {
        ES_REF_FREED();
        if (l->data) ES_DISCARD(l->data, (size_t)l->cap * sizeof(double));
        if (l->props) ES_DISCARD(l->props, (size_t)l->capprops * sizeof(es_prop));
        ES_DISCARD(l, sizeof(es_list));
#ifdef ES_REF_COUNT
        l->rc = ES_DEAD;
#endif
    }
}
/* A statement's own array, released if the statement made it. */
static inline void es_list_release_made(es_list *l) { es_list_release(l); }

/* Room for n elements, holes from the old length up to n. */
static inline void es_list_grow(es_list *l, uint32_t n) {
    /* The length read before the reallocation, a call GCC must take as changing *l: one read after lost what it
       knew, and let a later slice look past the new block (fuzz seed 4240). */
    uint32_t i, len = l->len;
    if (n > l->cap) {
        uint64_t c = (uint64_t)l->cap * 2u;
        double *d;
        if (c < n) c = n;
        if (c < 4u) c = 4u;
        if (c > 4294967295u) c = 4294967295u;
        d = (double *)es_regrow(l->data, (size_t)l->cap * sizeof(double), (size_t)c * sizeof(double));
        l->data = d;
        l->cap = (uint32_t)c;
    }
    for (i = len; i < n; i++) l->data[i] = es_hole();
    if (n > len) l->len = n;
}

static inline es_prop *es_list_prop(es_list *l, double k) {
    uint32_t j;
    for (j = 0; j < l->nprops; j++) if (l->props[j].key == k) return &l->props[j];
    return NULL;
}

/* a[k]: undefined (NaN here) for a hole or a key the array lacks. */
/* Whether index k, below the length, holds an element; and the one it does. */
static inline int es_list_holds(const es_list *l, double k) { uint32_t i = (uint32_t)k; return i < l->len && !es_is_hole(l->data[i]); }
static inline double es_list_at(const es_list *l, double k) { uint32_t i = (uint32_t)k; return i < l->len ? l->data[i] : (double)NAN; }
static inline double es_list_get(es_list *l, double k) {
    uint32_t i;
    es_prop *p;
    if (es_index_key(k, &i)) {
        double v = i < l->len ? l->data[i] : (double)NAN;
        return es_is_hole(v) ? (double)NAN : v;
    }
    p = es_list_prop(l, k);
    return p ? p->value : (double)NAN;
}
/* The same of a whole number k, an index wherever it is one of the elements'. */
static inline double es_list_geti(es_list *l, int64_t k) {
    if ((uint64_t)k < l->len) { double v = l->data[k]; return es_is_hole(v) ? (double)NAN : v; }
    return es_list_get(l, (double)k);
}
static inline double es_list_length(es_list *l) { return (double)l->len; }

/* a[k] and pop where undefined is told from NaN: a hole or a missing key as undefined itself (nil.h). */
static inline double es_list_get_nil(es_list *l, double k) {
    uint32_t i;
    es_prop *p;
    if (es_index_key(k, &i)) {
        double v = i < l->len ? l->data[i] : ES_NUM_UNDEF;
        return es_is_hole(v) ? ES_NUM_UNDEF : v;
    }
    p = es_list_prop(l, k);
    return p ? p->value : ES_NUM_UNDEF;
}
static inline double es_list_geti_nil(es_list *l, int64_t k) {
    if ((uint64_t)k < l->len) { double v = l->data[k]; return es_is_hole(v) ? ES_NUM_UNDEF : v; }
    return es_list_get_nil(l, (double)k);
}

/* a[k] = v: past the end leaves holes; a key not an index is kept beside. The caller's k is never NaN. */
static inline void es_list_set(es_list *l, double k, double v) {
    uint32_t i;
    es_prop *p;
    if (es_index_key(k, &i)) {
        if (i >= l->len) es_list_grow(l, i + 1u);
        l->data[i] = es_elem(v);
        return;
    }
    p = es_list_prop(l, k);
    if (p) { p->value = v; return; }
    if (l->nprops == l->capprops) {
        uint32_t c = l->capprops ? l->capprops * 2u : 4u;
        es_prop *q = (es_prop *)es_regrow(l->props, (size_t)l->capprops * sizeof(es_prop), (size_t)c * sizeof(es_prop));
        l->props = q;
        l->capprops = c;
    }
    l->props[l->nprops].key = k == 0.0 ? 0.0 : k;
    l->props[l->nprops].value = v;
    l->nprops++;
}

/* a.length = n: shorter drops the elements past n, longer adds holes. n is a length (the caller proved it). */
static inline void es_list_set_length(es_list *l, double n) {
    uint32_t m = (uint32_t)n;
    if (m <= l->len) l->len = m;
    else es_list_grow(l, m);
}

static inline double es_list_push(es_list *l, double v) {
    es_list_grow(l, l->len + 1u);
    l->data[l->len - 1u] = es_elem(v);
    return (double)l->len;
}
/* Out of line: inlined, a compiler follows v into the reallocation a push may make and warns of a dangling pointer. */
ES_ALLOC_FN double es_list_push_n(es_list *l, const double *v, uint32_t n) {
    uint32_t i;
    for (i = 0; i < n; i++) es_list_push(l, v[i]);
    return (double)l->len;
}
static inline double es_list_pop(es_list *l) {
    double v;
    if (l->len == 0) return (double)NAN;
    v = l->data[--l->len];
    return es_is_hole(v) ? (double)NAN : v;
}

static inline double es_list_pop_nil(es_list *l) {
    double v;
    if (l->len == 0) return ES_NUM_UNDEF;
    v = l->data[--l->len];
    return es_is_hole(v) ? ES_NUM_UNDEF : v;
}

ES_ALLOC_FN es_list *es_list_make(const double *v, uint32_t n) {
    es_list *l = es_list_new(n);
    uint32_t i;
    for (i = 0; i < n; i++) l->data[i] = es_elem(v[i]);
    l->len = n;
    return l;
}

/* slice: the elements, holes kept; the keys beside them stay. */
static inline es_list *es_list_slice(es_list *l, int hasStart, double start, int hasEnd, double end) {
    uint32_t a = hasStart ? es_rel_index(start, l->len) : 0u;
    uint32_t b = hasEnd ? es_rel_index(end, l->len) : l->len;
    uint32_t n = b > a ? b - a : 0u;
    es_list *r = es_list_new(n);
    if (n > 0) memcpy(r->data, l->data + a, (size_t)n * sizeof(double));
    r->len = n;
    return r;
}

/* Where a search starts: from the end when negative. */
static inline uint32_t es_list_from(es_list *l, int hasFrom, double from) {
    return hasFrom ? es_rel_index(from, l->len) : 0u;
}
/* indexOf: ===, holes skipped (NaN is found nowhere). */
static inline double es_list_index_of(es_list *l, double x, int hasFrom, double from) {
    uint32_t i;
    for (i = es_list_from(l, hasFrom, from); i < l->len; i++) if (l->data[i] == x) return (double)i;
    return -1.0;
}
/* includes: SameValueZero, a hole being undefined, which the caller never looks for. */
static inline int es_list_includes(es_list *l, double x, int hasFrom, double from) {
    uint32_t i;
    for (i = es_list_from(l, hasFrom, from); i < l->len; i++) {
        double e = l->data[i];
        if (e == x || (x != x && e != e && !es_is_hole(e))) return 1;
    }
    return 0;
}
/* fill: the same array back. */
static inline es_list *es_list_fill(es_list *l, double v, int hasStart, double start, int hasEnd, double end) {
    uint32_t a = hasStart ? es_rel_index(start, l->len) : 0u;
    uint32_t b = hasEnd ? es_rel_index(end, l->len) : l->len;
    double e = es_elem(v);
    for (; a < b; a++) l->data[a] = e;
    return l;
}
