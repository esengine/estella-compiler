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
/* The head: the count, the bytes the object takes (which class of small block it goes back to), and what lets
   go of what the fields hold (NULL when they hold only numbers). */
typedef struct es_obj { uint32_t rc; uint32_t size; union { void (*drop)(void *, int); uint64_t pad; } d; } es_obj;

/* Which of the module's shapes an object is, from 1, where it has values of any type to ask it of (ES_SHAPES): beside its
   size, which is then under 4096. */
#ifdef ES_WEAK
/* An object some WeakMap or WeakSet has (coll.h), told of its end. */
#define ES_WEAK_KEY 0x40000000u
static void es_weak_gone(void *key);
#endif
#ifdef ES_SHAPES
#define ES_OBJ_SIZE(s) ((s) & 0xFFFu)
#define ES_SHAPE_OF(o) (((es_obj *)(o))->size >> 12 & 0xFFFu)
#define ES_SHAPED(n) ((uint32_t)(n) << 12)
#elif defined(ES_WEAK)
#define ES_OBJ_SIZE(s) ((s) & 0x00FFFFFFu)
#else
#define ES_OBJ_SIZE(s) (s)
#endif

/* undefined: an address no allocation gives (in the null page), compared and never read, written, counted or freed.
   Not an object of the module's: a module sharing the engine's memory holds none. */
#define ES_UNDEF ((es_obj *)(uintptr_t)ES_NIL_MAX)

/* What was thrown, if anything (es_thrown, in the module's state): 1 a field read of undefined, 2 a field written;
   and which field, by its number in the module's table of thrown names: a module sharing the engine's memory may
   hold no string of its own, so the names are beside it (thrown_exports.h). */
static inline void es_throw(int kind, uint32_t field) { es_thrown = kind; es_thrown_field = field; }

/* A new object of size bytes, its count 1, its fields to be written: one of its size let go of before, when one is
   kept. Of a size known where it is made, a few loads and stores. */
static inline void *es_obj_make(size_t size, void (*drop)(void *, int)) {
    es_obj *o;
#ifdef ES_CYCLES
    if (es_roots.n >= es_root_limit) es_collect();
#endif
    o = (es_obj *)es_small_alloc(size);
    o->rc = 1;
    o->size = (uint32_t)size;
    o->d.drop = drop;
    ES_REF_MADE();
    return o;
}
/* The same, its fields zero. */
ES_ALLOC_FN void *es_obj_alloc(size_t size, void (*drop)(void *, int)) {
    void *o = es_obj_make(size, drop);
    memset((unsigned char *)o + sizeof(es_obj), 0, size - sizeof(es_obj));
    return o;
}
/* A function value's id, the first field of whichever environment it is (read as bytes: the caller knows not which). */
static inline double es_fn_id(const void *f) { double id; memcpy(&id, (const unsigned char *)f + sizeof(es_obj), 8); return id; }
/* Under ES_REF_COUNT an object let go is kept, its fields made 0xFF and its count ES_DEAD (ref.h ES_DISCARD). */
#ifdef ES_REF_COUNT
static inline void *es_obj_retain(void *p) {
    if (!ES_HELD(p)) return p;
    if (((es_obj *)p)->rc == ES_DEAD) abort();
    ((es_obj *)p)->rc++;
    return p;
}
#ifdef ES_CYCLES
static inline void es_obj_release(void *p) {
    if ((uintptr_t)p <= (uintptr_t)ES_UNDEF) return;
    if (((es_obj *)p)->rc == ES_DEAD) abort();
    es_node_release((es_node *)p);
}
#else
static inline void es_obj_release(void *p) {
    es_obj *o = (es_obj *)p;
    /* NULL and undefined in one compare: GCC threading a path where o was found == ES_UNDEF past two compares
       warned of the memset below writing the empty object at address 16. */
    if ((uintptr_t)o <= (uintptr_t)ES_UNDEF) return;
    if (o->rc == ES_DEAD) abort();
    if (--o->rc == 0) {
        ES_REF_FREED();
        o->rc = ES_DEAD;
        if (o->d.drop) o->d.drop(o, 0);
        memset((unsigned char *)o + 16u, 0xFF, ES_OBJ_SIZE(o->size) - 16u);
#ifdef ES_WEAK
        if (o->size & ES_WEAK_KEY) es_weak_gone(o);
#endif
    }
}
#endif
#else
static inline void *es_obj_retain(void *p) { if (ES_HELD(p)) ((es_obj *)p)->rc++; return p; }
#ifdef ES_CYCLES
static inline void es_obj_release(void *p) {
    es_obj *o = (es_obj *)p;
    if ((uintptr_t)p <= (uintptr_t)ES_UNDEF) return;
    /* One of numbers alone holds nothing to let go of. */
    if (!o->d.drop && !(o->size & 0x40000000u)) { if (--o->rc == 0) { ES_REF_FREED(); es_small_free(o, o->size & ES_SIZE_MASK); } return; }
    es_node_release((es_node *)p);
}
#else
static inline void es_obj_release(void *p) {
    es_obj *o = (es_obj *)p;
    if ((uintptr_t)o > (uintptr_t)ES_UNDEF && --o->rc == 0) {
#ifdef ES_WEAK
        uint32_t weak = o->size & ES_WEAK_KEY;
#endif
        ES_REF_FREED();
        if (o->d.drop) o->d.drop(o, 0);
        es_small_free(o, ES_OBJ_SIZE(o->size));
#ifdef ES_WEAK
        if (weak) es_weak_gone(o);
#endif
    }
}
#endif
#endif
/* The count a local held, once what it is given next holds the object as well: never the last, nor any less than before. */
static inline void es_obj_moved(void *p) { if (ES_HELD(p)) ((es_obj *)p)->rc--; }
/* A statement's own object, released if the statement made it. */
static inline void es_obj_release_made(void *p) { es_obj_release(p); }
