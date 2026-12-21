/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/coll.h: What every Set and Map starts with, whatever it holds (collection.h).
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). */

/* own lets go of all one holds, itself too; in a module that traces cycles it is es_node_contents of its kind (cycle.h). */
typedef struct es_coll { uint32_t rc; uint32_t mark; void (*own)(void *c, int mode); } es_coll;
#ifndef ES_CYCLES
/* Nothing traces. */
static inline void es_seen(const void *p) { (void)p; }
#endif
#ifdef ES_WEAK
/* Every WeakMap and WeakSet there is, each with what takes a key out of it: an object let go of, that some have had, is
   taken out of all, and what was kept for it let go of. The address alone is looked for, the object being gone. */
typedef struct es_weak { es_coll *c; int (*forget)(void *c, void *key); } es_weak;
static es_weak *es_weaks = NULL;
static uint32_t es_weaks_n = 0u, es_weaks_cap = 0u;
static ES_MAYBE_UNUSED void es_weak_add(es_coll *c, int (*forget)(void *, void *)) {
    if (es_weaks_n == es_weaks_cap) {
        uint32_t cap = es_weaks_cap ? es_weaks_cap * 2u : 8u;
        es_weaks = (es_weak *)es_regrow(es_weaks, (size_t)es_weaks_cap * sizeof(es_weak), (size_t)cap * sizeof(es_weak));
        es_weaks_cap = cap;
    }
    es_weaks[es_weaks_n].c = c;
    es_weaks[es_weaks_n++].forget = forget;
}
static ES_MAYBE_UNUSED void es_weak_drop(es_coll *c) {
    uint32_t i;
    for (i = 0; i < es_weaks_n; i++) if (es_weaks[i].c == c) { es_weaks[i] = es_weaks[--es_weaks_n]; return; }
}
/* From the last: one let go of on the way leaves its place to the last, which has been asked. */
static void es_weak_gone(void *key) {
    uint32_t i = es_weaks_n;
    while (i-- > 0u) if (i < es_weaks_n) es_weaks[i].forget(es_weaks[i].c, key);
}
static inline es_obj *es_weak_key(es_obj *k) { k->size |= ES_WEAK_KEY; return k; }
#endif
static inline void es_coll_release(es_coll *c) {
    if (!ES_HELD(c)) return;
    ES_LIVE(c->rc);
#ifdef ES_CYCLES
    es_node_release((es_node *)c);
#else
    if (--c->rc == 0) c->own(c, 0);
#endif
}
