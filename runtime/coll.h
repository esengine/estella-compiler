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
static inline void es_coll_release(es_coll *c) {
    if (!ES_HELD(c)) return;
    ES_LIVE(c->rc);
#ifdef ES_CYCLES
    es_node_release((es_node *)c);
#else
    if (--c->rc == 0) c->own(c, 0);
#endif
}
