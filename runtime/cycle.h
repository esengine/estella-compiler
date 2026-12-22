/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/cycle.h: Finds the values that only hold each other and lets go of them.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs).

   Counts never reach zero around a cycle: an object that keeps a function which keeps the object. A module whose types
   allow one (ES_CYCLES) keeps the values whose count fell but not to zero, the only ones a cycle can have been left
   by, and now and then tries each: what every count would be without the counts those reachable from it hold
   (Bacon and Rajan, "Concurrent Cycle Collection in Reference Counted Systems", the synchronous form).

   Run where an object is made: everything a function holds there is counted, by it or by what it was read from. */

/* What every value that may be in a cycle starts with. The mark: an object's size, a colour, and what it is. */
typedef struct es_node { uint32_t rc; uint32_t mark; } es_node;
#ifdef ES_SHAPES
#define ES_SIZE_MASK 0x00000FFFu
#else
#define ES_SIZE_MASK 0x00FFFFFFu
#endif
#define ES_COLOR 0x03000000u
#define ES_BLACK 0x00000000u
#define ES_GRAY 0x01000000u
#define ES_WHITE 0x02000000u
/* In es_roots; and, of an object, of a type that may be in a cycle (an array or a Map always may). */
#define ES_BUFFERED 0x04000000u
#define ES_CYCLIC 0x08000000u
#define ES_KIND(k) ((uint32_t)(k) << 28)
#define ES_KIND_OF(m) ((m) >> 28 & 3u)

typedef struct es_nodes { es_node **at; size_t n, cap; } es_nodes;
static es_nodes es_roots, es_stack, es_later;
/* How many are tried at once. The tests, which count what is alive, try few and so often. */
#ifdef ES_REF_COUNT
#define ES_ROOTS_LEAST 8u
#else
#define ES_ROOTS_LEAST 4096u
#endif
static size_t es_root_limit = ES_ROOTS_LEAST, es_visited = 0u;
static int es_phase = 0, es_letting_go = 0;

static inline void es_nodes_push(es_nodes *v, es_node *n) {
    if (v->n == v->cap) {
        size_t cap = v->cap ? v->cap * 2u : 256u;
        es_node **at = (es_node **)es_alloc(cap * sizeof(es_node *));
        if (v->n > 0) memcpy(at, v->at, v->n * sizeof(es_node *));
        if (v->at) ES_FREE(v->at);
        v->at = at;
        v->cap = cap;
    }
    v->at[v->n++] = n;
}

/* What a value holds, by the module's own kinds (after every kind is written): with mode 0 all let go of; 1 each that
   may be in a cycle given to es_seen; 2 the others let go of. */
static void es_node_contents(es_node *n, int mode);
/* The value's own memory. */
static void es_node_head(es_node *n);
#ifdef ES_WEAK
/* Objects some WeakMap has, let go of: taken out of each once what is being let go of is. */
static es_nodes es_keys_gone;
static void es_weak_gone(void *key);
#endif
static inline void es_was_key(es_node *n) {
#ifdef ES_WEAK
    if (n->mark & 0x40000000u) es_nodes_push(&es_keys_gone, n);
#else
    (void)n;
#endif
}
static inline void es_keys_out(void) {
#ifdef ES_WEAK
    while (es_keys_gone.n > 0) es_weak_gone(es_keys_gone.at[--es_keys_gone.n]);
#endif
}

static inline void es_paint(es_node *n, uint32_t color) { n->mark = (n->mark & ~ES_COLOR) | color; }

/* One held by a value being traced. */
static inline void es_seen(void *p) {
    es_node *n = (es_node *)p;
    if (!ES_HELD(p)) return;
    if (es_phase == 1) n->rc--;
    else if (es_phase == 3) { n->rc++; if ((n->mark & ES_COLOR) == ES_BLACK) return; es_paint(n, ES_BLACK); }
    es_nodes_push(&es_stack, n);
}

/* n's count is 0: what it holds let go of, and its memory, unless es_roots names it still. One that this lets go of in
   turn waits until this is done: a chain of any length takes no more stack than one. */
static void es_node_free(es_node *n) {
    if (es_letting_go) { es_nodes_push(&es_later, n); return; }
    es_letting_go = 1;
    for (;;) {
        ES_REF_FREED();
        es_node_contents(n, 0);
#ifdef ES_REF_COUNT
        n->rc = ES_DEAD;
#endif
        es_was_key(n);
        if (!(n->mark & ES_BUFFERED)) es_node_head(n);
        if (es_later.n == 0u) break;
        n = es_later.at[--es_later.n];
    }
    es_letting_go = 0;
    es_keys_out();
}
/* n's count fell to more than 0: it may be all that is left of a cycle. */
static inline void es_node_suspect(es_node *n) {
    if (!(n->mark & ES_BUFFERED)) { n->mark |= ES_BUFFERED; es_nodes_push(&es_roots, n); }
}
static inline void es_node_release(es_node *n) {
    if (--n->rc == 0) es_node_free(n);
    else if (n->mark & ES_CYCLIC) es_node_suspect(n);
}

/* Everything reached from n without the counts it holds of what it reaches. */
static void es_trial(es_node *n) {
    es_nodes_push(&es_stack, n);
    while (es_stack.n > 0) {
        n = es_stack.at[--es_stack.n];
        if ((n->mark & ES_COLOR) == ES_GRAY) continue;
        es_paint(n, ES_GRAY);
        es_visited++;
        es_phase = 1;
        es_node_contents(n, 1);
    }
}
/* n is held from outside: so is all it reaches, its counts given back. */
static void es_restore(es_node *n) {
    size_t base = es_stack.n;
    es_paint(n, ES_BLACK);
    es_nodes_push(&es_stack, n);
    while (es_stack.n > base) {
        n = es_stack.at[--es_stack.n];
        es_phase = 3;
        es_node_contents(n, 1);
    }
}
static void es_scan(es_node *n) {
    es_nodes_push(&es_stack, n);
    while (es_stack.n > 0) {
        n = es_stack.at[--es_stack.n];
        if ((n->mark & ES_COLOR) != ES_GRAY) continue;
        if (n->rc > 0) { es_restore(n); continue; }
        es_paint(n, ES_WHITE);
        es_phase = 2;
        es_node_contents(n, 1);
    }
}

/* Every cycle nothing outside holds, let go of. */
static void es_collect(void) {
    size_t i, k = 0;
    es_visited = 0u;
    for (i = 0; i < es_roots.n; i++) {
        es_node *n = es_roots.at[i];
        /* Let go of since: its memory was kept for this. */
        if (n->rc == 0 || n->rc == 0xDEADDEADu) { es_node_head(n); continue; }
        es_roots.at[k++] = n;
    }
    es_roots.n = k;
    for (i = 0; i < k; i++) es_trial(es_roots.at[i]);
    for (i = 0; i < k; i++) es_scan(es_roots.at[i]);
    for (i = 0; i < k; i++) {
        es_node *n = es_roots.at[i];
        n->mark &= ~ES_BUFFERED;
        es_nodes_push(&es_stack, n);
        while (es_stack.n > 0) {
            n = es_stack.at[--es_stack.n];
            if ((n->mark & ES_COLOR) != ES_WHITE || (n->mark & ES_BUFFERED)) continue;
            es_paint(n, ES_BLACK);
            es_phase = 2;
            es_node_contents(n, 1);
            es_nodes_push(&es_later, n);
        }
    }
    es_roots.n = 0;
    /* Each holds the others by no count: only what is in no cycle is let go of. */
    for (i = 0; i < es_later.n; i++) { ES_REF_FREED(); es_node_contents(es_later.at[i], 2); }
    for (i = 0; i < es_later.n; i++) { es_was_key(es_later.at[i]); es_node_head(es_later.at[i]); }
    es_later.n = 0;
    es_keys_out();
    /* In step with what a try costs, so a module of many live values is not looked through again and again. */
    es_root_limit = es_visited * 2u > ES_ROOTS_LEAST ? es_visited * 2u : ES_ROOTS_LEAST;
#ifdef ES_REF_COUNT
    es_root_limit = es_visited / 8u > ES_ROOTS_LEAST ? es_visited / 8u : ES_ROOTS_LEAST;
#endif
}
