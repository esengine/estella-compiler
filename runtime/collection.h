/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/collection.h: Set and Map, a template written in once per kind of key and value (runtime.ts).
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). */

/* ---------------------------------------------------------------------------
   A Set or a Map as ECMAScript keeps one: its entries in the order each key was
   first added, a key equal to another by SameValueZero (NaN is NaN, -0 is +0),
   and a deleted entry left empty where it was. Nothing is ever moved, so a walk
   in progress over the entries sees what JS's iterator sees: an entry added
   during it, and not one deleted before it got there. An index of entry numbers,
   by the key's hash, finds a key; it is rebuilt from the live entries only.

   Written in with, before it (and undefined after):
     ES_CL               the type's name
     ES_CL_KEY           double or es_str *
     ES_CL_KEY_HASH(k)   a uint32_t of the key, equal keys equal
     ES_CL_KEY_EQ(a, b)  SameValueZero
     ES_CL_KEY_NORM(k)   the key as stored (-0 as +0)
     ES_CL_KEY_RETAIN(k) / ES_CL_KEY_RELEASE(k)
     ES_CL_HAS_VALUE     1 for a Map
     ES_CL_VAL, ES_CL_VAL_RETAIN(v), ES_CL_VAL_RELEASE(v), ES_CL_VAL_UNDEF   a Map's values
     ES_CL_VAL_VISIT(v, mode)   cycle.h es_node_contents, of one value
     ES_CL_KEY_PLACE(k)  the place among an object's own keys of one that is an array index, or -1
   --------------------------------------------------------------------------- */
#define ES_CL_PASTE2(a, b) a##b
#define ES_CL_PASTE(a, b) ES_CL_PASTE2(a, b)
#define ES_CL_F(name) ES_CL_PASTE(ES_CL, _##name)

#if defined(ES_CYCLES) && ES_CL_KIND >= 0
#define ES_CL_NODE 1
#else
#define ES_CL_NODE 0
#endif

typedef struct ES_CL {
    uint32_t rc;
#if ES_CL_NODE
    uint32_t mark;
#endif
    uint32_t n;       /* entries used, live or empty */
    uint32_t live;    /* JS's size */
    uint32_t cap;     /* entries there is room for */
    uint32_t hcap;    /* index slots, a power of two; 0 before the first key */
    uint32_t filled;  /* index slots in use */
    ES_CL_KEY *keys;
#if ES_CL_HAS_VALUE
    ES_CL_VAL *vals;
#endif
    uint8_t *alive;
    uint32_t *index;  /* an entry's number + 1; 0 is an empty slot */
} ES_CL;

ES_ALLOC_FN ES_CL *ES_CL_F(new)(void) {
    ES_CL *c = (ES_CL *)es_alloc(sizeof(ES_CL));
    memset(c, 0, sizeof(ES_CL));
    c->rc = 1;
#if ES_CL_NODE
    c->mark = ES_CYCLIC | ES_KIND(ES_CL_KIND);
#endif
    ES_REF_MADE();
    return c;
}

static inline ES_CL *ES_CL_F(retain)(ES_CL *c) { if (ES_HELD(c)) { ES_LIVE(c->rc); c->rc++; } return c; }

#if ES_CL_NODE
/* cycle.h es_node_contents, of one of these: a key is in no cycle. */
static void ES_CL_F(contents)(ES_CL *c, int mode) {
    uint32_t i;
    for (i = 0; i < c->n; i++) {
        if (!c->alive[i]) continue;
        if (mode != 1) { ES_CL_KEY_RELEASE(c->keys[i]); }
        ES_CL_VAL_VISIT(c->vals[i], mode);
    }
    if (mode == 1) return;
    if (c->keys) ES_DISCARD(c->keys, (size_t)c->cap * sizeof(ES_CL_KEY));
    if (c->vals) ES_DISCARD(c->vals, (size_t)c->cap * sizeof(ES_CL_VAL));
    if (c->alive) ES_DISCARD(c->alive, (size_t)c->cap);
    if (c->index) ES_DISCARD(c->index, (size_t)c->hcap * sizeof(uint32_t));
}
static inline void ES_CL_F(release)(ES_CL *c) { if (!ES_HELD(c)) return; ES_LIVE(c->rc); es_node_release((es_node *)c); }
#else
ES_ALLOC_FN void ES_CL_F(free)(ES_CL *c) {
    uint32_t i;
    for (i = 0; i < c->n; i++) {
        if (!c->alive[i]) continue;
        ES_CL_KEY_RELEASE(c->keys[i]);
#if ES_CL_HAS_VALUE
        ES_CL_VAL_RELEASE(c->vals[i]);
#endif
    }
    ES_REF_FREED();
    if (c->keys) ES_DISCARD(c->keys, (size_t)c->cap * sizeof(ES_CL_KEY));
#if ES_CL_HAS_VALUE
    if (c->vals) ES_DISCARD(c->vals, (size_t)c->cap * sizeof(ES_CL_VAL));
#endif
    if (c->alive) ES_DISCARD(c->alive, (size_t)c->cap);
    if (c->index) ES_DISCARD(c->index, (size_t)c->hcap * sizeof(uint32_t));
    ES_DISCARD(c, sizeof(ES_CL));
#ifdef ES_REF_COUNT
    c->rc = ES_DEAD;
#endif
}
static inline void ES_CL_F(release)(ES_CL *c) { if (!ES_HELD(c)) return; ES_LIVE(c->rc); if (--c->rc == 0) ES_CL_F(free)(c); }
#endif
static inline void ES_CL_F(release_made)(ES_CL *c) { ES_CL_F(release)(c); }

#define ES_CL_NONE 0xFFFFFFFFu

/* The live entry holding k, or ES_CL_NONE. An empty entry's slot stays in the index until the next rebuild, so a
   probe walks past it rather than stopping there. */
static inline uint32_t ES_CL_F(find)(ES_CL *c, ES_CL_KEY k) {
    uint32_t mask, h, at;
    if (c->hcap == 0u) return ES_CL_NONE;
    mask = c->hcap - 1u;
    h = ES_CL_KEY_HASH(k) & mask;
    while ((at = c->index[h]) != 0u) {
        uint32_t e = at - 1u;
        if (c->alive[e] && ES_CL_KEY_EQ(c->keys[e], k)) return e;
        h = (h + 1u) & mask;
    }
    return ES_CL_NONE;
}

static inline void ES_CL_F(slot)(ES_CL *c, uint32_t e) {
    uint32_t mask = c->hcap - 1u, h = ES_CL_KEY_HASH(c->keys[e]) & mask;
    while (c->index[h] != 0u) h = (h + 1u) & mask;
    c->index[h] = e + 1u;
    c->filled++;
}

/* The index rebuilt at hcap slots, from the live entries alone. */
ES_ALLOC_FN void ES_CL_F(reindex)(ES_CL *c, uint32_t hcap) {
    uint32_t e;
    if (c->index) ES_FREE(c->index);
    c->index = (uint32_t *)es_alloc((size_t)hcap * sizeof(uint32_t));
    memset(c->index, 0, (size_t)hcap * sizeof(uint32_t));
    c->hcap = hcap;
    c->filled = 0u;
    for (e = 0; e < c->n; e++) if (c->alive[e]) ES_CL_F(slot)(c, e);
}

/* A new entry at the end; the caller found k absent. */
ES_ALLOC_FN uint32_t ES_CL_F(append)(ES_CL *c, ES_CL_KEY k) {
    uint32_t e;
    if (c->n == c->cap) {
        uint64_t cap = c->cap ? (uint64_t)c->cap * 2u : 4u;
        if (cap > 4294967295u) cap = 4294967295u;
        c->keys = (ES_CL_KEY *)es_regrow(c->keys, (size_t)c->cap * sizeof(ES_CL_KEY), (size_t)cap * sizeof(ES_CL_KEY));
#if ES_CL_HAS_VALUE
        c->vals = (ES_CL_VAL *)es_regrow(c->vals, (size_t)c->cap * sizeof(ES_CL_VAL), (size_t)cap * sizeof(ES_CL_VAL));
#endif
        c->alive = (uint8_t *)es_regrow(c->alive, (size_t)c->cap, (size_t)cap);
        c->cap = (uint32_t)cap;
    }
    if ((uint64_t)(c->filled + 1u) * 2u > c->hcap) {
        uint32_t h = 8u;
        while (h < (c->live + 1u) * 4u) h *= 2u;
        ES_CL_F(reindex)(c, h);
    }
    e = c->n++;
    c->keys[e] = ES_CL_KEY_RETAIN(k);
    c->alive[e] = 1u;
    c->live++;
    ES_CL_F(slot)(c, e);
    return e;
}

static inline int ES_CL_F(has)(ES_CL *c, ES_CL_KEY k) { return ES_CL_F(find)(c, ES_CL_KEY_NORM(k)) != ES_CL_NONE; }

/* delete: the entry left empty where it is, what it held let go of. */
static inline int ES_CL_F(delete)(ES_CL *c, ES_CL_KEY k) {
    uint32_t e = ES_CL_F(find)(c, ES_CL_KEY_NORM(k));
    if (e == ES_CL_NONE) return 0;
    c->alive[e] = 0u;
    c->live--;
    ES_CL_KEY_RELEASE(c->keys[e]);
#if ES_CL_HAS_VALUE
    ES_CL_VAL_RELEASE(c->vals[e]);
#endif
    return 1;
}

/* clear: every entry left empty, as the spec leaves them; a key added after goes after them. */
static inline void ES_CL_F(clear)(ES_CL *c) {
    uint32_t e;
    for (e = 0; e < c->n; e++) {
        if (!c->alive[e]) continue;
        c->alive[e] = 0u;
        ES_CL_KEY_RELEASE(c->keys[e]);
#if ES_CL_HAS_VALUE
        ES_CL_VAL_RELEASE(c->vals[e]);
#endif
    }
    c->live = 0u;
}

static inline double ES_CL_F(size)(ES_CL *c) { return (double)c->live; }
/* A walk over the entries: how many there are, live or empty, whether one is live, and what it holds. */
static inline double ES_CL_F(slots)(ES_CL *c) { return (double)c->n; }
static inline int ES_CL_F(live_at)(ES_CL *c, double i) { return i < (double)c->n && c->alive[(uint32_t)i]; }
static inline ES_CL_KEY ES_CL_F(key_at)(ES_CL *c, double i) { return c->keys[(uint32_t)i]; }

#if ES_CL_HAS_VALUE
static inline ES_CL_VAL ES_CL_F(val_at)(ES_CL *c, double i) { return c->vals[(uint32_t)i]; }
/* get, borrowed: undefined for a key it lacks. */
static inline ES_CL_VAL ES_CL_F(get)(ES_CL *c, ES_CL_KEY k) {
    uint32_t e = ES_CL_F(find)(c, ES_CL_KEY_NORM(k));
    return e == ES_CL_NONE ? ES_CL_VAL_UNDEF : c->vals[e];
}
/* set: the new value counted before the old one is let go of (they may be one). */
static inline void ES_CL_F(set)(ES_CL *c, ES_CL_KEY k, ES_CL_VAL v) {
    uint32_t e;
    k = ES_CL_KEY_NORM(k);
    e = ES_CL_F(find)(c, k);
    if (e != ES_CL_NONE) {
        ES_CL_VAL old = c->vals[e];
        c->vals[e] = ES_CL_VAL_RETAIN(v);
        ES_CL_VAL_RELEASE(old);
        return;
    }
    e = ES_CL_F(append)(c, k);
    c->vals[e] = ES_CL_VAL_RETAIN(v);
}
/* Another of the same entries, in the order an object lists its keys: the array indices by size, then the rest as they
   were added. */
ES_ALLOC_FN ES_CL *ES_CL_F(copy)(ES_CL *c) {
    ES_CL *out = ES_CL_F(new)();
    uint32_t i, j, n = 0u, gap;
    for (i = 0; i < c->n; i++) if (c->alive[i] && ES_CL_KEY_PLACE(c->keys[i]) >= 0.0) n++;
    if (n > 0u) {
        uint32_t *at = (uint32_t *)es_alloc((size_t)n * sizeof(uint32_t));
        for (i = 0, j = 0; i < c->n; i++) if (c->alive[i] && ES_CL_KEY_PLACE(c->keys[i]) >= 0.0) at[j++] = i;
        for (gap = n / 2u; gap > 0u; gap /= 2u) {
            for (i = gap; i < n; i++) {
                uint32_t e = at[i];
                double p = ES_CL_KEY_PLACE(c->keys[e]);
                for (j = i; j >= gap && ES_CL_KEY_PLACE(c->keys[at[j - gap]]) > p; j -= gap) at[j] = at[j - gap];
                at[j] = e;
            }
        }
        for (i = 0; i < n; i++) ES_CL_F(set)(out, c->keys[at[i]], c->vals[at[i]]);
        ES_DISCARD(at, (size_t)n * sizeof(uint32_t));
    }
    for (i = 0; i < c->n; i++) if (c->alive[i] && ES_CL_KEY_PLACE(c->keys[i]) < 0.0) ES_CL_F(set)(out, c->keys[i], c->vals[i]);
    return out;
}
#else
/* add: a key it has stays where it was first added. */
static inline void ES_CL_F(add)(ES_CL *c, ES_CL_KEY k) {
    k = ES_CL_KEY_NORM(k);
    if (ES_CL_F(find)(c, k) == ES_CL_NONE) (void)ES_CL_F(append)(c, k);
}
#endif

#undef ES_CL_NONE
#undef ES_CL_F
#undef ES_CL_PASTE
#undef ES_CL_PASTE2
#undef ES_CL
#undef ES_CL_KEY
#undef ES_CL_KEY_HASH
#undef ES_CL_KEY_EQ
#undef ES_CL_KEY_NORM
#undef ES_CL_KEY_RETAIN
#undef ES_CL_KEY_RELEASE
#undef ES_CL_HAS_VALUE
#undef ES_CL_KIND
#undef ES_CL_NODE
#undef ES_CL_VAL
#undef ES_CL_VAL_RETAIN
#undef ES_CL_VAL_RELEASE
#undef ES_CL_VAL_UNDEF
#undef ES_CL_VAL_VISIT
#undef ES_CL_KEY_PLACE
