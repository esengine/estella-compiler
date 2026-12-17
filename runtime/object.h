/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/object.h: Objects held by reference: a count, then each field in eight bytes; undefined, and what was thrown.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs).

   An object a module keeps in arrays is one JS object wherever it is
   held: counted by reference, its fields written through any name for
   it. Each field is eight bytes after a sixteen-byte head (the count, the size,
   and what lets go of the arrays and objects its fields hold): a number
   a double, a boolean an int64, an array or an object its address, so a
   caller outside C lays one out by its field's place alone.

   `undefined`, what an array answers for an element it does not have,
   is one static object no field of which is ever read: a read or write
   of a field of it throws JS's TypeError. A function that throws sets
   `es_thrown` and returns at once, releasing what it holds; each
   caller in the module does the same on seeing it set, and a caller
   outside C takes it with es_take_thrown.

   An array of objects is an array of numbers' twin: a hole is NULL,
   an element that is `undefined` is the static, and keys that are not
   indices are kept beside. */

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
