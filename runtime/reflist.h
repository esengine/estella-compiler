/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/reflist.h: An array of counted elements (objects, strings): a template, written in once per kind of element.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). */

/* ---------------------------------------------------------------------------
   An array of counted elements: a length, the elements below it (ES_RL_NONE a hole),
   and the keys that are not indices beside them. The rules of an array of
   numbers (list.h), each element holding a count of what it points at.

   A template, written in once per kind of element, with these defined first
   (and undefined at the end):
     ES_RL              the array's type, and its functions' prefix (es_olist)
     ES_RL_ELEM         the element's type (es_obj *)
     ES_RL_NONE         what a hole is held as, ES_RL_IS(x) whether x is no hole
     ES_RL_RETAIN(x)    x counted once more, as an ES_RL_ELEM
     ES_RL_RELEASE(x)   x let go of
     ES_RL_UNDEF        what an element that is not there reads as
     ES_RL_KIND         which of the values that may be in a cycle it is (cycle.h), or -1: only in a module with one
     ES_RL_EQ(a, b)     whether two elements are one (the same object, equal strings), ES_RL_SAME(a, b) the same but
                        that NaN is itself
     ES_RL_VISIT(x, m)  cycle.h es_node_contents, of one element
   --------------------------------------------------------------------------- */
#define ES_RL_PASTE2(a, b) a##b
#define ES_RL_PASTE(a, b) ES_RL_PASTE2(a, b)
#define ES_RL_F(name) ES_RL_PASTE(ES_RL, _##name)

typedef struct ES_RL_F(kv) { double key; ES_RL_ELEM value; } ES_RL_F(kv);

#if defined(ES_CYCLES) && ES_RL_KIND >= 0
#define ES_RL_NODE 1
#else
#define ES_RL_NODE 0
#endif

typedef struct ES_RL {
    uint32_t rc;
#if ES_RL_NODE
    uint32_t mark;
#endif
    uint32_t len;
    uint32_t cap;
    uint32_t nprops;
    uint32_t capprops;
    ES_RL_ELEM *data;
    ES_RL_F(kv) *props;
} ES_RL;

ES_ALLOC_FN ES_RL *ES_RL_F(new)(uint32_t cap) {
    ES_RL *l = (ES_RL *)es_alloc(sizeof(ES_RL));
    l->rc = 1;
#if ES_RL_NODE
    l->mark = ES_CYCLIC | ES_KIND(ES_RL_KIND);
#endif
    l->len = 0;
    l->cap = cap;
    l->nprops = 0;
    l->capprops = 0;
    l->data = cap > 0 ? (ES_RL_ELEM *)es_alloc((size_t)cap * sizeof(ES_RL_ELEM)) : NULL;
    l->props = NULL;
    ES_REF_MADE();
    return l;
}

static inline ES_RL *ES_RL_F(retain)(ES_RL *l) { if (ES_HELD(l)) { ES_LIVE(l->rc); l->rc++; } return l; }
#if ES_RL_NODE
/* cycle.h es_node_contents, of one of these. */
static void ES_RL_F(contents)(ES_RL *l, int mode) {
    uint32_t i;
    for (i = 0; i < l->len; i++) ES_RL_VISIT(l->data[i], mode);
    for (i = 0; i < l->nprops; i++) ES_RL_VISIT(l->props[i].value, mode);
    if (mode == 1) return;
    if (l->data) ES_DISCARD(l->data, (size_t)l->cap * sizeof(ES_RL_ELEM));
    if (l->props) ES_DISCARD(l->props, (size_t)l->capprops * sizeof(ES_RL_F(kv)));
}
static inline void ES_RL_F(release)(ES_RL *l) { if (!ES_HELD(l)) return; ES_LIVE(l->rc); es_node_release((es_node *)l); }
#else
ES_ALLOC_FN void ES_RL_F(free)(ES_RL *l) {
    uint32_t i;
    for (i = 0; i < l->len; i++) ES_RL_RELEASE(l->data[i]);
    for (i = 0; i < l->nprops; i++) ES_RL_RELEASE(l->props[i].value);
    ES_REF_FREED();
    if (l->data) ES_DISCARD(l->data, (size_t)l->cap * sizeof(ES_RL_ELEM));
    if (l->props) ES_DISCARD(l->props, (size_t)l->capprops * sizeof(ES_RL_F(kv)));
    ES_DISCARD(l, sizeof(ES_RL));
#ifdef ES_REF_COUNT
    l->rc = ES_DEAD;
#endif
}
static inline void ES_RL_F(release)(ES_RL *l) { if (!ES_HELD(l)) return; ES_LIVE(l->rc); if (--l->rc == 0) ES_RL_F(free)(l); }
#endif
static inline void ES_RL_F(release_made)(ES_RL *l) { ES_RL_F(release)(l); }

/* Whether index k, below the length, holds an element, undefined or not; and the one it does, borrowed. */
static inline int ES_RL_F(holds)(const ES_RL *l, double k) { uint32_t i = (uint32_t)k; return i < l->len && ES_RL_IS(l->data[i]); }
static inline ES_RL_ELEM ES_RL_F(at)(const ES_RL *l, double k) { uint32_t i = (uint32_t)k; return i < l->len && ES_RL_IS(l->data[i]) ? l->data[i] : ES_RL_UNDEF; }

/* Room for n elements, holes from the old length up to n. */
static inline void ES_RL_F(grow)(ES_RL *l, uint32_t n) {
    /* The length read before the reallocation, a call GCC must take as changing *l: one read after lost what it
       knew, and let a later slice look past the new block (fuzz seed 4240). */
    uint32_t i, len = l->len;
    if (n > l->cap) {
        uint64_t c = (uint64_t)l->cap * 2u;
        ES_RL_ELEM *d;
        if (c < n) c = n;
        if (c < 4u) c = 4u;
        if (c > 4294967295u) c = 4294967295u;
        d = (ES_RL_ELEM *)es_regrow(l->data, (size_t)l->cap * sizeof(ES_RL_ELEM), (size_t)c * sizeof(ES_RL_ELEM));
        l->data = d;
        l->cap = (uint32_t)c;
    }
    for (i = len; i < n; i++) l->data[i] = ES_RL_NONE;
    if (n > len) l->len = n;
}

static inline ES_RL_F(kv) *ES_RL_F(prop)(ES_RL *l, double k) {
    uint32_t j;
    for (j = 0; j < l->nprops; j++) if (l->props[j].key == k) return &l->props[j];
    return NULL;
}

/* a[k], borrowed: undefined for a hole or a key the array lacks. */
static inline ES_RL_ELEM ES_RL_F(get)(ES_RL *l, double k) {
    uint32_t i;
    ES_RL_F(kv) *p;
    if (es_index_key(k, &i)) {
        ES_RL_ELEM v = i < l->len ? l->data[i] : ES_RL_NONE;
        return ES_RL_IS(v) ? v : ES_RL_UNDEF;
    }
    p = ES_RL_F(prop)(l, k);
    return p ? p->value : ES_RL_UNDEF;
}
/* The same of a whole number k, an index wherever it is one of the elements'. */
static inline ES_RL_ELEM ES_RL_F(geti)(ES_RL *l, int64_t k) {
    if ((uint64_t)k < l->len && ES_RL_IS(l->data[k])) return l->data[k];
    return ES_RL_F(get)(l, (double)k);
}
static inline double ES_RL_F(length)(ES_RL *l) { return (double)l->len; }

/* a[k] = v: the new one counted before the old one is let go (they may be one). The caller's k is never NaN. */
static inline void ES_RL_F(set)(ES_RL *l, double k, ES_RL_ELEM v) {
    uint32_t i;
    ES_RL_F(kv) *p;
    ES_RL_ELEM old;
    ES_RL_RETAIN(v);
    if (es_index_key(k, &i)) {
        if (i >= l->len) ES_RL_F(grow)(l, i + 1u);
        old = l->data[i];
        l->data[i] = v;
        ES_RL_RELEASE(old);
        return;
    }
    p = ES_RL_F(prop)(l, k);
    if (p) { old = p->value; p->value = v; ES_RL_RELEASE(old); return; }
    if (l->nprops == l->capprops) {
        uint32_t c = l->capprops ? l->capprops * 2u : 4u;
        ES_RL_F(kv) *q = (ES_RL_F(kv) *)es_regrow(l->props, (size_t)l->capprops * sizeof(ES_RL_F(kv)), (size_t)c * sizeof(ES_RL_F(kv)));
        l->props = q;
        l->capprops = c;
    }
    l->props[l->nprops].key = k == 0.0 ? 0.0 : k;
    l->props[l->nprops].value = v;
    l->nprops++;
}

/* a.length = n: shorter lets go of the elements past n, longer adds holes. n is a length (the caller proved it). */
static inline void ES_RL_F(set_length)(ES_RL *l, double n) {
    uint32_t m = (uint32_t)n;
    if (m <= l->len) {
        while (l->len > m) ES_RL_RELEASE(l->data[--l->len]);
    } else {
        ES_RL_F(grow)(l, m);
    }
}

static inline double ES_RL_F(push)(ES_RL *l, ES_RL_ELEM v) {
    ES_RL_F(grow)(l, l->len + 1u);
    l->data[l->len - 1u] = ES_RL_RETAIN(v);
    return (double)l->len;
}
ES_ALLOC_FN double ES_RL_F(push_n)(ES_RL *l, ES_RL_ELEM const *v, uint32_t n) {
    uint32_t i;
    for (i = 0; i < n; i++) ES_RL_F(push)(l, v[i]);
    return (double)l->len;
}
/* The last element, the caller's to own: undefined when empty or a hole. */
static inline ES_RL_ELEM ES_RL_F(pop)(ES_RL *l) {
    ES_RL_ELEM v;
    if (l->len == 0) return (ES_RL_ELEM)ES_RL_RETAIN(ES_RL_UNDEF);
    v = l->data[--l->len];
    return ES_RL_IS(v) ? v : (ES_RL_ELEM)ES_RL_RETAIN(ES_RL_UNDEF);
}

ES_ALLOC_FN ES_RL *ES_RL_F(make)(ES_RL_ELEM const *v, uint32_t n) {
    ES_RL *l = ES_RL_F(new)(n);
    uint32_t i;
    for (i = 0; i < n; i++) l->data[i] = ES_RL_RETAIN(v[i]);
    l->len = n;
    return l;
}

/* slice: the elements, holes kept, each counted once more; the keys beside them stay. */
static inline ES_RL *ES_RL_F(slice)(ES_RL *l, int hasStart, double start, int hasEnd, double end) {
    uint32_t a = hasStart ? es_rel_index(start, l->len) : 0u;
    uint32_t b = hasEnd ? es_rel_index(end, l->len) : l->len;
    uint32_t n = b > a ? b - a : 0u;
    uint32_t i;
    ES_RL *r = ES_RL_F(new)(n);
    for (i = 0; i < n; i++) {
        ES_RL_ELEM v = l->data[a + i];
        r->data[i] = ES_RL_IS(v) ? ES_RL_RETAIN(v) : ES_RL_NONE;
    }
    r->len = n;
    return r;
}

/* indexOf: the same object, holes skipped; undefined finds an element that is undefined. */
static inline double ES_RL_F(index_of)(ES_RL *l, ES_RL_ELEM x, int hasFrom, double from) {
    uint32_t i;
    for (i = hasFrom ? es_rel_index(from, l->len) : 0u; i < l->len; i++) if (ES_RL_IS(l->data[i]) && ES_RL_EQ(l->data[i], x)) return (double)i;
    return -1.0;
}
/* includes: as indexOf, but a hole is undefined. */
static inline int ES_RL_F(includes)(ES_RL *l, ES_RL_ELEM x, int hasFrom, double from) {
    uint32_t i;
    for (i = hasFrom ? es_rel_index(from, l->len) : 0u; i < l->len; i++) {
        ES_RL_ELEM e = l->data[i];
        if (ES_RL_IS(e) ? ES_RL_SAME(e, x) : x == ES_RL_UNDEF) return 1;
    }
    return 0;
}
/* fill: the same array back. */
static inline ES_RL *ES_RL_F(fill)(ES_RL *l, ES_RL_ELEM v, int hasStart, double start, int hasEnd, double end) {
    uint32_t a = hasStart ? es_rel_index(start, l->len) : 0u;
    uint32_t b = hasEnd ? es_rel_index(end, l->len) : l->len;
    for (; a < b; a++) {
        ES_RL_ELEM old = l->data[a];
        l->data[a] = ES_RL_RETAIN(v);
        ES_RL_RELEASE(old);
    }
    return l;
}

#undef ES_RL_F
#undef ES_RL_PASTE
#undef ES_RL_PASTE2
#undef ES_RL
#undef ES_RL_ELEM
#undef ES_RL_RETAIN
#undef ES_RL_RELEASE
#undef ES_RL_UNDEF
#undef ES_RL_EQ
#undef ES_RL_SAME
#undef ES_RL_NONE
#undef ES_RL_IS
#undef ES_RL_VISIT
#undef ES_RL_KIND
#undef ES_RL_NODE
