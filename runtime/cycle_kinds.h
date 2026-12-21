/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/cycle_kinds.h: What each kind of value that may be in a cycle holds, once every kind is written (cycle.h).
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). ES_NODE_KINDS is the module's: a case for each kind of array and Map it has. */
static void es_node_contents(es_node *n, int mode) {
    switch (ES_KIND_OF(n->mark)) {
        ES_NODE_KINDS
        default: {
            es_obj *o = (es_obj *)n;
            if (o->d.drop) o->d.drop(o, mode);
#ifdef ES_REF_COUNT
            if (mode != 1) memset((unsigned char *)o + 16u, 0xFF, (o->size & ES_SIZE_MASK) - 16u);
#endif
        }
    }
}
static void es_node_head(es_node *n) {
#ifdef ES_REF_COUNT
    n->rc = ES_DEAD;
#else
    if (ES_KIND_OF(n->mark) == 0u) es_small_free(n, n->mark & ES_SIZE_MASK);
    else ES_FREE(n);
#endif
}
