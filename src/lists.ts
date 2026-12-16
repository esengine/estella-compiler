// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    lists.ts
 * @brief   The C a module function's arrays of numbers run on.
 *
 * @details A JS array, as JS keeps one: a length, the elements below it (a
 *          hole where nothing was written), and beside them the keys that are
 *          not indices (`a[-1]`, `a[1.5]`, `a[2 ** 32]`), in the order they
 *          were first written. Counted by reference, and written through
 *          whichever name holds it. A hole is one NaN bit pattern no number
 *          stored here has: a stored NaN is made the canonical one first.
 */

/** A hole's bits, high and low words: what the wrapper writes for one and reads back. */
export const HOLE_HI = 0x7ff80000;
export const HOLE_LO = 0x00000bad;

/** The array runtime, written into the header of a module that uses arrays. */
export function listRuntime(): string {
    return `
/* ---------------------------------------------------------------------------
   Arrays of numbers: a length, the elements below it, holes, and the keys
   that are not indices beside them.
   --------------------------------------------------------------------------- */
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
    uint64_t u = ((uint64_t)${HOLE_HI}u << 32) | ${HOLE_LO}u;
    double d;
    memcpy(&d, &u, 8);
    return d;
}
static inline int es_is_hole(double v) {
    uint64_t u;
    memcpy(&u, &v, 8);
    return u == (((uint64_t)${HOLE_HI}u << 32) | ${HOLE_LO}u);
}
/* A number as stored: any NaN the canonical one, so none is taken for a hole. */
static inline double es_elem(double v) { return v != v ? (double)NAN : v; }

ES_ALLOC_FN es_list *es_list_new(uint32_t cap) {
    es_list *l = (es_list *)malloc(sizeof(es_list));
    if (!l) abort();
    l->rc = 1;
    l->len = 0;
    l->cap = cap;
    l->nprops = 0;
    l->capprops = 0;
    l->data = cap > 0 ? (double *)malloc((size_t)cap * sizeof(double)) : NULL;
    if (cap > 0 && !l->data) abort();
    l->props = NULL;
    ES_REF_MADE();
    return l;
}

static inline es_list *es_list_retain(es_list *l) { l->rc++; return l; }
static inline void es_list_release(es_list *l) {
    if (l && --l->rc == 0) { ES_REF_FREED(); free(l->data); free(l->props); free(l); }
}
/* A statement's own array, released if the statement made it. */
static inline void es_list_release_made(es_list *l) { es_list_release(l); }

/* Room for n elements, holes from the old length up to n. */
static inline void es_list_grow(es_list *l, uint32_t n) {
    uint32_t i;
    if (n > l->cap) {
        uint64_t c = (uint64_t)l->cap * 2u;
        double *d;
        if (c < n) c = n;
        if (c < 4u) c = 4u;
        if (c > 4294967295u) c = 4294967295u;
        d = (double *)realloc(l->data, (size_t)c * sizeof(double));
        if (!d) abort();
        l->data = d;
        l->cap = (uint32_t)c;
    }
    for (i = l->len; i < n; i++) l->data[i] = es_hole();
    if (n > l->len) l->len = n;
}

/* Whether k is an array index (a whole number below 2^32 - 1, -0 the index 0), and which. */
static inline int es_index_key(double k, uint32_t *i) {
    if (!(k >= 0.0 && k <= 4294967294.0) || k != trunc(k)) return 0;
    *i = (uint32_t)k;
    return 1;
}
static inline es_prop *es_list_prop(es_list *l, double k) {
    uint32_t j;
    for (j = 0; j < l->nprops; j++) if (l->props[j].key == k) return &l->props[j];
    return NULL;
}

/* a[k]: undefined (NaN here) for a hole or a key the array lacks. */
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
static inline double es_list_length(es_list *l) { return (double)l->len; }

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
        es_prop *q = (es_prop *)realloc(l->props, (size_t)c * sizeof(es_prop));
        if (!q) abort();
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
/* Out of line: inlined, a compiler follows v into the realloc a push may make and warns of a dangling pointer. */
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
`;
}

/** The exported half: what a caller outside C makes, reads and drops an array with. */
export const LIST_EXPORTS = `/* An array for a caller: made with es_list_alloc (n elements to write through
   es_list_data, a hole as es_hole's bits), its keys beside read through
   es_list_prop_key / _value; one a function returns is the caller's, dropped with es_list_drop. */
ES_EXPORT es_list *es_list_alloc(uint32_t n) { es_list *l = es_list_new(n); es_list_grow(l, n); return l; }
ES_EXPORT double *es_list_data(es_list *l) { return l->data; }
ES_EXPORT uint32_t es_list_size(es_list *l) { return l->len; }
ES_EXPORT uint32_t es_list_props(es_list *l) { return l->nprops; }
ES_EXPORT double es_list_prop_key(es_list *l, uint32_t j) { return l->props[j].key; }
ES_EXPORT double es_list_prop_value(es_list *l, uint32_t j) { return l->props[j].value; }
ES_EXPORT void es_list_drop(es_list *l) { es_list_release(l); }`;

export const LIST_DECLS = `ES_EXPORT es_list *es_list_alloc(uint32_t n);
ES_EXPORT double *es_list_data(es_list *l);
ES_EXPORT uint32_t es_list_size(es_list *l);
ES_EXPORT uint32_t es_list_props(es_list *l);
ES_EXPORT double es_list_prop_key(es_list *l, uint32_t j);
ES_EXPORT double es_list_prop_value(es_list *l, uint32_t j);
ES_EXPORT void es_list_drop(es_list *l);`;
