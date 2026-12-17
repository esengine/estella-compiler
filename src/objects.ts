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
/* The head: the count, the bytes the object takes (which pool it goes back to), and what lets go of what the
   fields hold (NULL when they hold only numbers); while pooled, the next object of its size. */
typedef struct es_obj { uint32_t rc; uint32_t size; union { void (*drop)(void *); void *next; uint64_t pad; } d; } es_obj;

/* undefined: an address no allocation gives (in the null page), compared and never read, written, counted or freed.
   Not an object of the module's: a module sharing the engine's memory holds none. */
#define ES_UNDEF ((es_obj *)(uintptr_t)16u)

/* What was thrown, if anything (es_thrown, in the module's state): 1 a field read of undefined, 2 a field written; and which field. */
static inline void es_throw(int kind, const char *field) { es_thrown = kind; es_thrown_field = field; }

/* A new object of size bytes, zeroed, its count 1: one of its size let go of before, when one is kept. */
ES_ALLOC_FN void *es_obj_alloc(size_t size, void (*drop)(void *)) {
    uint32_t k = (uint32_t)((size + 15u) >> 4);
    es_obj *o;
    if (k >= 1u && k <= ES_POOL_CLASSES && es_pooled[k - 1u] > 0u) {
        o = (es_obj *)es_pool[k - 1u];
        es_pool[k - 1u] = o->d.next;
        es_pooled[k - 1u]--;
    } else {
        o = (es_obj *)es_alloc(k <= ES_POOL_CLASSES ? (size_t)k << 4 : size);
    }
    memset(o, 0, size);
    o->rc = 1;
    o->size = (uint32_t)size;
    o->d.drop = drop;
    ES_REF_MADE();
    return o;
}
/* An object nothing holds: kept for the next of its size, or freed when as many are kept already. */
static inline void es_obj_free(es_obj *o) {
    uint32_t k = (o->size + 15u) >> 4;
    if (k >= 1u && k <= ES_POOL_CLASSES && es_pooled[k - 1u] < ES_POOL_KEEP) {
        o->d.next = es_pool[k - 1u];
        es_pool[k - 1u] = o;
        es_pooled[k - 1u]++;
        return;
    }
    ES_FREE(o);
}
/* Under ES_REF_COUNT an object let go is kept, marked dead, and never freed: a count wrong by one
   then shows as a dead object touched (abort, or a test reading it), not as memory that still looks right. */
#ifdef ES_REF_COUNT
#define ES_DEAD 0xDEADDEADu
static inline void *es_obj_retain(void *p) {
    if (p == (void *)ES_UNDEF) return p;
    if (((es_obj *)p)->rc == ES_DEAD) abort();
    ((es_obj *)p)->rc++;
    return p;
}
static inline void es_obj_release(void *p) {
    es_obj *o = (es_obj *)p;
    if (!o || o == ES_UNDEF) return;
    if (o->rc == ES_DEAD) abort();
    if (--o->rc == 0) { ES_REF_FREED(); o->rc = ES_DEAD; if (o->d.drop) o->d.drop(o); }
}
#else
static inline void *es_obj_retain(void *p) { if (p != (void *)ES_UNDEF) ((es_obj *)p)->rc++; return p; }
static inline void es_obj_release(void *p) {
    es_obj *o = (es_obj *)p;
    if (o && o != ES_UNDEF && --o->rc == 0) { ES_REF_FREED(); if (o->d.drop) o->d.drop(o); es_obj_free(o); }
}
#endif
/* A statement's own object, released if the statement made it. */
static inline void es_obj_release_made(void *p) { es_obj_release(p); }
`;
}

/** How one kind of counted element is held in an array: its C type, its count, what undefined is, and how two are one. */
interface RefElem {
    readonly list: string;
    readonly elem: string;
    readonly what: string;
    readonly retain: string;
    readonly release: string;
    readonly undef: string;
    /** C for "a and b are one": the same object, or equal strings. */
    readonly eq: (a: string, b: string) => string;
}

/** Arrays of objects: the array of numbers' rules, each element an object's count. */
export function objectListRuntime(): string {
    return refListRuntime({ list: 'es_olist', elem: 'es_obj', what: 'objects', retain: '(es_obj *)es_obj_retain', release: 'es_obj_release',
        undef: 'ES_UNDEF', eq: (a, b) => `${a} == ${b}` });
}

/** Arrays of strings: the same rules, equality by code unit, undefined es_str_undef. */
export function stringListRuntime(): string {
    return refListRuntime({ list: 'es_slist', elem: 'es_str', what: 'strings', retain: 'es_retain', release: 'es_release',
        undef: 'ES_STR_UNDEF', eq: (a, b) => `es_str_eq(${a}, ${b})` });
}

/** An array of counted elements, one kind's C. */
function refListRuntime(k: RefElem): string {
    const { list: L, elem: E, retain: R, release: D, undef: U } = k;
    return `
/* ---------------------------------------------------------------------------
   Arrays of ${k.what}: a length, the elements below it (NULL a hole), and the
   keys that are not indices beside them.
   --------------------------------------------------------------------------- */
typedef struct ${L}_kv { double key; ${E} *value; } ${L}_kv;

typedef struct ${L} {
    uint32_t rc;
    uint32_t len;
    uint32_t cap;
    uint32_t nprops;
    uint32_t capprops;
    ${E} **data;
    ${L}_kv *props;
} ${L};

ES_ALLOC_FN ${L} *${L}_new(uint32_t cap) {
    ${L} *l = (${L} *)es_alloc(sizeof(${L}));
    l->rc = 1;
    l->len = 0;
    l->cap = cap;
    l->nprops = 0;
    l->capprops = 0;
    l->data = cap > 0 ? (${E} **)es_alloc((size_t)cap * sizeof(${E} *)) : NULL;
    l->props = NULL;
    ES_REF_MADE();
    return l;
}

static inline ${L} *${L}_retain(${L} *l) { l->rc++; return l; }
ES_ALLOC_FN void ${L}_free(${L} *l) {
    uint32_t i;
    for (i = 0; i < l->len; i++) ${D}(l->data[i]);
    for (i = 0; i < l->nprops; i++) ${D}(l->props[i].value);
    ES_REF_FREED();
    if (l->data) ES_FREE(l->data);
    if (l->props) ES_FREE(l->props);
    ES_FREE(l);
}
static inline void ${L}_release(${L} *l) { if (l && --l->rc == 0) ${L}_free(l); }
static inline void ${L}_release_made(${L} *l) { ${L}_release(l); }

/* Room for n elements, holes from the old length up to n. */
static inline void ${L}_grow(${L} *l, uint32_t n) {
    uint32_t i;
    if (n > l->cap) {
        uint64_t c = (uint64_t)l->cap * 2u;
        ${E} **d;
        if (c < n) c = n;
        if (c < 4u) c = 4u;
        if (c > 4294967295u) c = 4294967295u;
        d = (${E} **)es_regrow(l->data, (size_t)l->cap * sizeof(${E} *), (size_t)c * sizeof(${E} *));
        l->data = d;
        l->cap = (uint32_t)c;
    }
    for (i = l->len; i < n; i++) l->data[i] = NULL;
    if (n > l->len) l->len = n;
}

static inline ${L}_kv *${L}_prop(${L} *l, double k) {
    uint32_t j;
    for (j = 0; j < l->nprops; j++) if (l->props[j].key == k) return &l->props[j];
    return NULL;
}

/* a[k], borrowed: undefined for a hole or a key the array lacks. */
static inline ${E} *${L}_get(${L} *l, double k) {
    uint32_t i;
    ${L}_kv *p;
    if (es_index_key(k, &i)) {
        ${E} *v = i < l->len ? l->data[i] : NULL;
        return v ? v : ${U};
    }
    p = ${L}_prop(l, k);
    return p ? p->value : ${U};
}
static inline double ${L}_length(${L} *l) { return (double)l->len; }

/* a[k] = v: the new one counted before the old one is let go (they may be one). The caller's k is never NaN. */
static inline void ${L}_set(${L} *l, double k, ${E} *v) {
    uint32_t i;
    ${L}_kv *p;
    ${E} *old;
    ${R}(v);
    if (es_index_key(k, &i)) {
        if (i >= l->len) ${L}_grow(l, i + 1u);
        old = l->data[i];
        l->data[i] = v;
        ${D}(old);
        return;
    }
    p = ${L}_prop(l, k);
    if (p) { old = p->value; p->value = v; ${D}(old); return; }
    if (l->nprops == l->capprops) {
        uint32_t c = l->capprops ? l->capprops * 2u : 4u;
        ${L}_kv *q = (${L}_kv *)es_regrow(l->props, (size_t)l->capprops * sizeof(${L}_kv), (size_t)c * sizeof(${L}_kv));
        l->props = q;
        l->capprops = c;
    }
    l->props[l->nprops].key = k == 0.0 ? 0.0 : k;
    l->props[l->nprops].value = v;
    l->nprops++;
}

/* a.length = n: shorter lets go of the elements past n, longer adds holes. n is a length (the caller proved it). */
static inline void ${L}_set_length(${L} *l, double n) {
    uint32_t m = (uint32_t)n;
    if (m <= l->len) {
        while (l->len > m) ${D}(l->data[--l->len]);
    } else {
        ${L}_grow(l, m);
    }
}

static inline double ${L}_push(${L} *l, ${E} *v) {
    ${L}_grow(l, l->len + 1u);
    l->data[l->len - 1u] = ${R}(v);
    return (double)l->len;
}
ES_ALLOC_FN double ${L}_push_n(${L} *l, ${E} *const *v, uint32_t n) {
    uint32_t i;
    for (i = 0; i < n; i++) ${L}_push(l, v[i]);
    return (double)l->len;
}
/* The last element, the caller's to own: undefined when empty or a hole. */
static inline ${E} *${L}_pop(${L} *l) {
    ${E} *v;
    if (l->len == 0) return (${E} *)${R}(${U});
    v = l->data[--l->len];
    return v ? v : (${E} *)${R}(${U});
}

ES_ALLOC_FN ${L} *${L}_make(${E} *const *v, uint32_t n) {
    ${L} *l = ${L}_new(n);
    uint32_t i;
    for (i = 0; i < n; i++) l->data[i] = ${R}(v[i]);
    l->len = n;
    return l;
}

/* slice: the elements, holes kept, each counted once more; the keys beside them stay. */
static inline ${L} *${L}_slice(${L} *l, int hasStart, double start, int hasEnd, double end) {
    uint32_t a = hasStart ? es_rel_index(start, l->len) : 0u;
    uint32_t b = hasEnd ? es_rel_index(end, l->len) : l->len;
    uint32_t n = b > a ? b - a : 0u;
    uint32_t i;
    ${L} *r = ${L}_new(n);
    for (i = 0; i < n; i++) {
        ${E} *v = l->data[a + i];
        r->data[i] = v ? ${R}(v) : NULL;
    }
    r->len = n;
    return r;
}

/* indexOf: the same object, holes skipped; undefined finds an element that is undefined. */
static inline double ${L}_index_of(${L} *l, ${E} *x, int hasFrom, double from) {
    uint32_t i;
    for (i = hasFrom ? es_rel_index(from, l->len) : 0u; i < l->len; i++) if (l->data[i] && ${k.eq('l->data[i]', 'x')}) return (double)i;
    return -1.0;
}
/* includes: as indexOf, but a hole is undefined. */
static inline int ${L}_includes(${L} *l, ${E} *x, int hasFrom, double from) {
    uint32_t i;
    for (i = hasFrom ? es_rel_index(from, l->len) : 0u; i < l->len; i++) {
        ${E} *e = l->data[i];
        if (e ? ${k.eq('e', 'x')} : x == ${U}) return 1;
    }
    return 0;
}
/* fill: the same array back. */
static inline ${L} *${L}_fill(${L} *l, ${E} *v, int hasStart, double start, int hasEnd, double end) {
    uint32_t a = hasStart ? es_rel_index(start, l->len) : 0u;
    uint32_t b = hasEnd ? es_rel_index(end, l->len) : l->len;
    for (; a < b; a++) {
        ${E} *old = l->data[a];
        l->data[a] = ${R}(v);
        ${D}(old);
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

/** The exported half of an array of counted elements: made, filled (each counted), read and let go of by a caller outside C. */
function refListExports(L: string, E: string, retain: string, release: string): string {
    return `/* An array for a caller: made with ${L}_alloc (n elements, each NULL for a hole, written
   through ${L}_data with ${L}_put, which counts the element), its keys beside read through
   ${L}_prop_key / _value. */
ES_EXPORT ${L} *${L}_alloc(uint32_t n) { ${L} *l = ${L}_new(n); ${L}_grow(l, n); return l; }
ES_EXPORT void ${L}_put(${L} *l, uint32_t i, ${E} *v) { ${E} *old = l->data[i]; l->data[i] = v ? ${retain}(v) : NULL; if (old) ${release}(old); }
ES_EXPORT ${E} **${L}_data(${L} *l) { return l->data; }
ES_EXPORT uint32_t ${L}_size(${L} *l) { return l->len; }
ES_EXPORT uint32_t ${L}_props(${L} *l) { return l->nprops; }
ES_EXPORT double ${L}_prop_key(${L} *l, uint32_t j) { return l->props[j].key; }
ES_EXPORT ${E} *${L}_prop_value(${L} *l, uint32_t j) { return l->props[j].value; }
ES_EXPORT void ${L}_drop(${L} *l) { ${L}_release(l); }`;
}

function refListDecls(L: string, E: string): string {
    return `ES_EXPORT ${L} *${L}_alloc(uint32_t n);
ES_EXPORT void ${L}_put(${L} *l, uint32_t i, ${E} *v);
ES_EXPORT ${E} **${L}_data(${L} *l);
ES_EXPORT uint32_t ${L}_size(${L} *l);
ES_EXPORT uint32_t ${L}_props(${L} *l);
ES_EXPORT double ${L}_prop_key(${L} *l, uint32_t j);
ES_EXPORT ${E} *${L}_prop_value(${L} *l, uint32_t j);
ES_EXPORT void ${L}_drop(${L} *l);`;
}

export const OBJECT_LIST_EXPORTS = refListExports('es_olist', 'es_obj', '(es_obj *)es_obj_retain', 'es_obj_release');
export const OBJECT_LIST_DECLS = refListDecls('es_olist', 'es_obj');
export const STRING_LIST_EXPORTS = refListExports('es_slist', 'es_str', 'es_retain', 'es_release');
export const STRING_LIST_DECLS = refListDecls('es_slist', 'es_str');
