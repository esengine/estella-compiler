// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    objects.ts
 * @brief   The C a module function's objects held by reference, and arrays of them, run on.
 *
 * @details An object a module keeps in arrays is one JS object wherever it is
 *          held: counted by reference, its fields written through any name for
 *          it. Each field is eight bytes after a sixteen-byte head (the count,
 *          and what lets go of the arrays and objects its fields hold): a number
 *          a double, a boolean an int64, an array or an object its address, so a
 *          caller outside C lays one out by its field's place alone.
 *
 *          `undefined`, what an array answers for an element it does not have,
 *          is one static object no field of which is ever read: a read or write
 *          of a field of it throws JS's TypeError. A function that throws sets
 *          `es_thrown` and returns at once, releasing what it holds; each
 *          caller in the module does the same on seeing it set, and a caller
 *          outside C takes it with es_take_thrown.
 *
 *          An array of objects is an array of numbers' twin: a hole is NULL,
 *          an element that is `undefined` is the static, and keys that are not
 *          indices are kept beside.
 */

/** The object runtime, written into the header of a module that holds objects by reference. */
export function objectRuntime(): string {
    return `
/* ---------------------------------------------------------------------------
   Objects held by reference: a count, then each field in eight bytes.
   --------------------------------------------------------------------------- */
/* The head: the count, and what lets go of what the fields hold (NULL when they hold only numbers). */
typedef struct es_obj { uint64_t rc; union { void (*drop)(void *); uint64_t pad; } d; } es_obj;

/* undefined: never freed (its count starts far above any it reaches), never read. */
static es_obj es_undef_obj = { (uint64_t)1 << 62, { NULL } };
#define ES_UNDEF (&es_undef_obj)

/* What was thrown, if anything: 1 a field read of undefined, 2 a field written; and which field. */
static int es_thrown = 0;
static const char *es_thrown_field = "";
static inline void es_throw(int kind, const char *field) { es_thrown = kind; es_thrown_field = field; }

ES_ALLOC_FN void *es_obj_alloc(size_t size, void (*drop)(void *)) {
    es_obj *o = (es_obj *)calloc(1, size);
    if (!o) abort();
    o->rc = 1;
    o->d.drop = drop;
    ES_REF_MADE();
    return o;
}
/* Under ES_REF_COUNT an object let go is kept, marked dead, and never freed: a count wrong by one
   then shows as a dead object touched (abort, or a test reading it), not as memory that still looks right. */
#ifdef ES_REF_COUNT
#define ES_DEAD ((uint64_t)0xDEADDEADDEADDEADull)
static inline void *es_obj_retain(void *p) { if (((es_obj *)p)->rc == ES_DEAD) abort(); ((es_obj *)p)->rc++; return p; }
static inline void es_obj_release(void *p) {
    es_obj *o = (es_obj *)p;
    if (!o) return;
    if (o->rc == ES_DEAD) abort();
    if (--o->rc == 0) { ES_REF_FREED(); o->rc = ES_DEAD; if (o->d.drop) o->d.drop(o); }
}
#else
static inline void *es_obj_retain(void *p) { ((es_obj *)p)->rc++; return p; }
static inline void es_obj_release(void *p) {
    es_obj *o = (es_obj *)p;
    if (o && --o->rc == 0) { ES_REF_FREED(); if (o->d.drop) o->d.drop(o); free(o); }
}
#endif
/* A statement's own object, released if the statement made it. */
static inline void es_obj_release_made(void *p) { es_obj_release(p); }
`;
}

/** Arrays of objects: the array of numbers' rules, each element an object's count. */
export function objectListRuntime(): string {
    return `
/* ---------------------------------------------------------------------------
   Arrays of objects: a length, the elements below it (NULL a hole), and the
   keys that are not indices beside them.
   --------------------------------------------------------------------------- */
typedef struct es_oprop { double key; es_obj *value; } es_oprop;

typedef struct es_olist {
    uint32_t rc;
    uint32_t len;
    uint32_t cap;
    uint32_t nprops;
    uint32_t capprops;
    es_obj **data;
    es_oprop *props;
} es_olist;

ES_ALLOC_FN es_olist *es_olist_new(uint32_t cap) {
    es_olist *l = (es_olist *)malloc(sizeof(es_olist));
    if (!l) abort();
    l->rc = 1;
    l->len = 0;
    l->cap = cap;
    l->nprops = 0;
    l->capprops = 0;
    l->data = cap > 0 ? (es_obj **)malloc((size_t)cap * sizeof(es_obj *)) : NULL;
    if (cap > 0 && !l->data) abort();
    l->props = NULL;
    ES_REF_MADE();
    return l;
}

static inline es_olist *es_olist_retain(es_olist *l) { l->rc++; return l; }
ES_ALLOC_FN void es_olist_free(es_olist *l) {
    uint32_t i;
    for (i = 0; i < l->len; i++) es_obj_release(l->data[i]);
    for (i = 0; i < l->nprops; i++) es_obj_release(l->props[i].value);
    ES_REF_FREED();
    free(l->data);
    free(l->props);
    free(l);
}
static inline void es_olist_release(es_olist *l) { if (l && --l->rc == 0) es_olist_free(l); }
static inline void es_olist_release_made(es_olist *l) { es_olist_release(l); }

/* Room for n elements, holes from the old length up to n. */
static inline void es_olist_grow(es_olist *l, uint32_t n) {
    uint32_t i;
    if (n > l->cap) {
        uint64_t c = (uint64_t)l->cap * 2u;
        es_obj **d;
        if (c < n) c = n;
        if (c < 4u) c = 4u;
        if (c > 4294967295u) c = 4294967295u;
        d = (es_obj **)realloc(l->data, (size_t)c * sizeof(es_obj *));
        if (!d) abort();
        l->data = d;
        l->cap = (uint32_t)c;
    }
    for (i = l->len; i < n; i++) l->data[i] = NULL;
    if (n > l->len) l->len = n;
}

static inline es_oprop *es_olist_prop(es_olist *l, double k) {
    uint32_t j;
    for (j = 0; j < l->nprops; j++) if (l->props[j].key == k) return &l->props[j];
    return NULL;
}

/* a[k], borrowed: undefined for a hole or a key the array lacks. */
static inline es_obj *es_olist_get(es_olist *l, double k) {
    uint32_t i;
    es_oprop *p;
    if (es_index_key(k, &i)) {
        es_obj *v = i < l->len ? l->data[i] : NULL;
        return v ? v : ES_UNDEF;
    }
    p = es_olist_prop(l, k);
    return p ? p->value : ES_UNDEF;
}
static inline double es_olist_length(es_olist *l) { return (double)l->len; }

/* a[k] = v: the new one counted before the old one is let go (they may be one). The caller's k is never NaN. */
static inline void es_olist_set(es_olist *l, double k, es_obj *v) {
    uint32_t i;
    es_oprop *p;
    es_obj *old;
    es_obj_retain(v);
    if (es_index_key(k, &i)) {
        if (i >= l->len) es_olist_grow(l, i + 1u);
        old = l->data[i];
        l->data[i] = v;
        es_obj_release(old);
        return;
    }
    p = es_olist_prop(l, k);
    if (p) { old = p->value; p->value = v; es_obj_release(old); return; }
    if (l->nprops == l->capprops) {
        uint32_t c = l->capprops ? l->capprops * 2u : 4u;
        es_oprop *q = (es_oprop *)realloc(l->props, (size_t)c * sizeof(es_oprop));
        if (!q) abort();
        l->props = q;
        l->capprops = c;
    }
    l->props[l->nprops].key = k == 0.0 ? 0.0 : k;
    l->props[l->nprops].value = v;
    l->nprops++;
}

/* a.length = n: shorter lets go of the elements past n, longer adds holes. n is a length (the caller proved it). */
static inline void es_olist_set_length(es_olist *l, double n) {
    uint32_t m = (uint32_t)n;
    if (m <= l->len) {
        while (l->len > m) es_obj_release(l->data[--l->len]);
    } else {
        es_olist_grow(l, m);
    }
}

static inline double es_olist_push(es_olist *l, es_obj *v) {
    es_olist_grow(l, l->len + 1u);
    l->data[l->len - 1u] = (es_obj *)es_obj_retain(v);
    return (double)l->len;
}
ES_ALLOC_FN double es_olist_push_n(es_olist *l, es_obj *const *v, uint32_t n) {
    uint32_t i;
    for (i = 0; i < n; i++) es_olist_push(l, v[i]);
    return (double)l->len;
}
/* The last element, the caller's to own: undefined when empty or a hole. */
static inline es_obj *es_olist_pop(es_olist *l) {
    es_obj *v;
    if (l->len == 0) return (es_obj *)es_obj_retain(ES_UNDEF);
    v = l->data[--l->len];
    return v ? v : (es_obj *)es_obj_retain(ES_UNDEF);
}

ES_ALLOC_FN es_olist *es_olist_make(es_obj *const *v, uint32_t n) {
    es_olist *l = es_olist_new(n);
    uint32_t i;
    for (i = 0; i < n; i++) l->data[i] = (es_obj *)es_obj_retain(v[i]);
    l->len = n;
    return l;
}

/* slice: the elements, holes kept, each counted once more; the keys beside them stay. */
static inline es_olist *es_olist_slice(es_olist *l, int hasStart, double start, int hasEnd, double end) {
    uint32_t a = hasStart ? es_rel_index(start, l->len) : 0u;
    uint32_t b = hasEnd ? es_rel_index(end, l->len) : l->len;
    uint32_t n = b > a ? b - a : 0u;
    uint32_t i;
    es_olist *r = es_olist_new(n);
    for (i = 0; i < n; i++) {
        es_obj *v = l->data[a + i];
        r->data[i] = v ? (es_obj *)es_obj_retain(v) : NULL;
    }
    r->len = n;
    return r;
}

/* indexOf: the same object, holes skipped; undefined finds an element that is undefined. */
static inline double es_olist_index_of(es_olist *l, es_obj *x, int hasFrom, double from) {
    uint32_t i;
    for (i = hasFrom ? es_rel_index(from, l->len) : 0u; i < l->len; i++) if (l->data[i] == x) return (double)i;
    return -1.0;
}
/* includes: as indexOf, but a hole is undefined. */
static inline int es_olist_includes(es_olist *l, es_obj *x, int hasFrom, double from) {
    uint32_t i;
    for (i = hasFrom ? es_rel_index(from, l->len) : 0u; i < l->len; i++) {
        es_obj *e = l->data[i];
        if (e == x || (!e && x == ES_UNDEF)) return 1;
    }
    return 0;
}
/* fill: the same array back. */
static inline es_olist *es_olist_fill(es_olist *l, es_obj *v, int hasStart, double start, int hasEnd, double end) {
    uint32_t a = hasStart ? es_rel_index(start, l->len) : 0u;
    uint32_t b = hasEnd ? es_rel_index(end, l->len) : l->len;
    for (; a < b; a++) {
        es_obj *old = l->data[a];
        l->data[a] = (es_obj *)es_obj_retain(v);
        es_obj_release(old);
    }
    return l;
}
`;
}

/**
 * The exported half: what a caller outside C makes objects and arrays of them with, and learns a throw
 * by. `shapes` is how many shapes the module holds by reference: es_obj_new's kind is one's place
 * among them, which says what lets go of its fields.
 */
export function objectExports(drops: readonly (string | null)[]): string {
    return `/* Objects for a caller: es_obj_new gives one of n fields of the kind-th shape (each
   8 bytes after a 16-byte head, written by the caller; an array or object in a field
   is put there with es_obj_put_*, which counts it), es_undefined the one undefined is;
   one a function returns is the caller's, dropped with es_obj_drop. es_take_thrown
   says whether the call just made threw (1 a read, 2 a write, of a field of
   undefined) and forgets it; es_thrown_name names the field. */
static void (*const es_obj_drops[])(void *) = { ${drops.map((d) => d ?? 'NULL').join(', ') || 'NULL'} };
ES_EXPORT void *es_obj_new(uint32_t n, uint32_t kind) { return es_obj_alloc(16u + 8u * (size_t)n, es_obj_drops[kind]); }
ES_EXPORT void es_obj_put_obj(void *o, uint32_t k, void *v) { void **at = (void **)((unsigned char *)o + 16u + 8u * k); void *old = *at; *at = es_obj_retain(v); es_obj_release(old); }
${OBJECT_EXPORTS_REST}`;
}

const OBJECT_EXPORTS_REST = `ES_EXPORT void *es_undefined(void) { return ES_UNDEF; }
ES_EXPORT void es_obj_drop(void *o) { es_obj_release(o); }
ES_EXPORT int es_take_thrown(void) { int t = es_thrown; es_thrown = 0; return t; }
ES_EXPORT const char *es_thrown_name(void) { return es_thrown_field; }`;

export const OBJECT_DECLS = `ES_EXPORT void *es_obj_new(uint32_t n, uint32_t kind);
ES_EXPORT void es_obj_put_obj(void *o, uint32_t k, void *v);
ES_EXPORT void *es_undefined(void);
ES_EXPORT void es_obj_drop(void *o);
ES_EXPORT int es_take_thrown(void);
ES_EXPORT const char *es_thrown_name(void);`;

export const OBJECT_LIST_EXPORTS = `/* An array of objects for a caller: made with es_olist_alloc (n elements, each
   NULL for a hole, written through es_olist_data with es_olist_put, which counts
   the object), its keys beside read through es_olist_prop_key / _value. */
ES_EXPORT es_olist *es_olist_alloc(uint32_t n) { es_olist *l = es_olist_new(n); es_olist_grow(l, n); return l; }
ES_EXPORT void es_olist_put(es_olist *l, uint32_t i, es_obj *v) { es_obj *old = l->data[i]; l->data[i] = v ? (es_obj *)es_obj_retain(v) : NULL; es_obj_release(old); }
ES_EXPORT es_obj **es_olist_data(es_olist *l) { return l->data; }
ES_EXPORT uint32_t es_olist_size(es_olist *l) { return l->len; }
ES_EXPORT uint32_t es_olist_props(es_olist *l) { return l->nprops; }
ES_EXPORT double es_olist_prop_key(es_olist *l, uint32_t j) { return l->props[j].key; }
ES_EXPORT es_obj *es_olist_prop_value(es_olist *l, uint32_t j) { return l->props[j].value; }
ES_EXPORT void es_olist_drop(es_olist *l) { es_olist_release(l); }`;

export const OBJECT_LIST_DECLS = `ES_EXPORT es_olist *es_olist_alloc(uint32_t n);
ES_EXPORT void es_olist_put(es_olist *l, uint32_t i, es_obj *v);
ES_EXPORT es_obj **es_olist_data(es_olist *l);
ES_EXPORT uint32_t es_olist_size(es_olist *l);
ES_EXPORT uint32_t es_olist_props(es_olist *l);
ES_EXPORT double es_olist_prop_key(es_olist *l, uint32_t j);
ES_EXPORT es_obj *es_olist_prop_value(es_olist *l, uint32_t j);
ES_EXPORT void es_olist_drop(es_olist *l);`;
