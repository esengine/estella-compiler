/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/ref.h: Values counted by reference: where memory comes from, a string's head, the module's state, ECMAScript's index rules.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). */

/* ---------------------------------------------------------------------------
   Values counted by reference: strings and arrays. A function's own are
   released by the time it returns, a parameter is borrowed, one returned is
   the caller's.
   --------------------------------------------------------------------------- */
#include <stdio.h>
#include <stdlib.h>

/* ES_REF_COUNT keeps the objects alive in es_ref_live: a test that ends at 0 leaks none. */
#ifdef ES_REF_COUNT
extern long es_ref_live;
#define ES_REF_MADE() (++es_ref_live)
#define ES_REF_FREED() (--es_ref_live)
#else
#define ES_REF_MADE() ((void)0)
#define ES_REF_FREED() ((void)0)
#endif

/* What is let go of. Under ES_REF_COUNT (the tests) it is kept, not freed, every byte made 0xFF and its count
   ES_DEAD: read after it was let go of, a number is a NaN, a length is 2^32-1 and an address points nowhere, never
   what it held, and a count raised or lowered again aborts. A borrow the analysis got wrong (ownership.ts) is then
   a wrong answer or a crash, not memory that still looks right. */
#ifdef ES_REF_COUNT
#define ES_DEAD 0xDEADDEADu
#define ES_DISCARD(p, n) memset((p), 0xFF, (n))
#define ES_LIVE(rc) do { if ((rc) == ES_DEAD) abort(); } while (0)
#else
#define ES_DISCARD(p, n) ES_FREE(p)
#define ES_LIVE(rc) ((void)0)
#endif

/* Out of line: a compiler that follows a fresh block into every caller
   cannot always see each part written before it is read, and warns. */
#if defined(__GNUC__) || defined(__clang__)
#define ES_ALLOC_FN __attribute__((noinline, unused)) static
#define ES_MAYBE_UNUSED __attribute__((unused))
#elif defined(_MSC_VER)
#define ES_ALLOC_FN __declspec(noinline) static
#define ES_MAYBE_UNUSED
#else
#define ES_ALLOC_FN static
#define ES_MAYBE_UNUSED
#endif

/* Where memory comes from. A module sharing the engine's WebAssembly memory (ES_ENGINE_HEAP) takes it from
   the engine's allocator, which its loader hands it: an allocator of its own would manage the same bytes. */
#ifdef ES_ENGINE_HEAP
__attribute__((import_module("env"), import_name("es_heap_alloc"))) void *es_heap_alloc(size_t n);
__attribute__((import_module("env"), import_name("es_heap_free"))) void es_heap_free(void *p);
#define ES_FREE(p) es_heap_free(p)
#define ES_OUT_OF_MEMORY() __builtin_trap()
static inline void *es_alloc(size_t n) { void *p = es_heap_alloc(n); if (!p) ES_OUT_OF_MEMORY(); return p; }
/* n bytes for the old's, the first of them kept: the engine's allocator is not asked to resize. */
static inline void *es_regrow(void *p, size_t old, size_t n) {
    void *q = es_alloc(n);
    if (p) { memcpy(q, p, old < n ? old : n); es_heap_free(p); }
    return q;
}
#else
#define ES_FREE(p) free(p)
#define ES_OUT_OF_MEMORY() abort()
static inline void *es_alloc(size_t n) { void *p = malloc(n); if (!p) ES_OUT_OF_MEMORY(); return p; }
static inline void *es_regrow(void *p, size_t old, size_t n) {
    void *q = realloc(p, n);
    (void)old;
    if (!q) ES_OUT_OF_MEMORY();
    return q;
}
#endif

/* A string's head; stringRuntime holds what is done with one. */
typedef struct es_str {
    uint32_t rc;
    uint32_t len;
    const uint16_t *u;
} es_str;

/* A literal's count: never raised, never lowered, never freed. */
#define ES_STR_IMMORTAL 0xFFFFFFFFu

/* What a module keeps beside its functions: what was thrown, and the strings any module may name.
   A module sharing the engine's memory holds no data of its own (its data would sit at an address the
   engine owns): its state is the block its loader puts above its stack, written by es_state_init. */
/* Small blocks let go of, strings and objects alike, are kept for the next of their size, up to ES_POOL_KEEP of
   each: most a program lets go of it makes again (es_small_alloc). In 16-byte steps up to 256 bytes. */
#define ES_POOL_CLASSES 16u
#define ES_POOL_KEEP 1024u
typedef struct es_state {
    int thrown;
    const char *thrown_field;
    es_str empty, t, f, undef, undefined_text;
    uint16_t units[18];
    void *pool[ES_POOL_CLASSES];
    uint32_t pooled[ES_POOL_CLASSES];
} es_state;
#ifdef ES_ENGINE_HEAP
uintptr_t emscripten_stack_get_base(void);
#define ES_STATE ((es_state *)emscripten_stack_get_base())
static inline void es_state_runtime_init(void) {
    es_state *st = ES_STATE;
    uint16_t *u = st->units;
    uint32_t i;
    /* Each unit stored as an immediate: a table of them would be data. */
    u[0] = 't'; u[1] = 'r'; u[2] = 'u'; u[3] = 'e';
    u[4] = 'f'; u[5] = 'a'; u[6] = 'l'; u[7] = 's'; u[8] = 'e';
    u[9] = 'u'; u[10] = 'n'; u[11] = 'd'; u[12] = 'e'; u[13] = 'f'; u[14] = 'i'; u[15] = 'n'; u[16] = 'e'; u[17] = 'd';
    st->thrown = 0;
    st->thrown_field = 0;
    for (i = 0; i < ES_POOL_CLASSES; i++) { st->pool[i] = 0; st->pooled[i] = 0; }
    st->empty.rc = st->t.rc = st->f.rc = st->undef.rc = st->undefined_text.rc = ES_STR_IMMORTAL;
    st->empty.len = 0; st->empty.u = st->units;
    st->t.len = 4; st->t.u = st->units;
    st->f.len = 5; st->f.u = st->units + 4;
    st->undef.len = 9; st->undef.u = st->units + 9;
    st->undefined_text.len = 9; st->undefined_text.u = st->units + 9;
}
#define es_thrown (ES_STATE->thrown)
#define es_thrown_field (ES_STATE->thrown_field)
#define es_pool (ES_STATE->pool)
#define es_pooled (ES_STATE->pooled)
#define ES_STR_EMPTY (&ES_STATE->empty)
#define ES_STR_TRUE (&ES_STATE->t)
#define ES_STR_FALSE (&ES_STATE->f)
#define ES_STR_UNDEF (&ES_STATE->undef)
#define ES_STR_UNDEFINED_TEXT (&ES_STATE->undefined_text)
#else
/* Natively each is a static of its own. The strings are const: a compiler that sees their count is immortal
   drops the free a release of one would otherwise hold (and does not warn of it). */
static ES_MAYBE_UNUSED const uint16_t es_static_units[18] = { 't', 'r', 'u', 'e', 'f', 'a', 'l', 's', 'e', 'u', 'n', 'd', 'e', 'f', 'i', 'n', 'e', 'd' };
static ES_MAYBE_UNUSED const es_str es_str_empty_v = { ES_STR_IMMORTAL, 0, es_static_units };
static ES_MAYBE_UNUSED const es_str es_str_true_v = { ES_STR_IMMORTAL, 4, es_static_units };
static ES_MAYBE_UNUSED const es_str es_str_false_v = { ES_STR_IMMORTAL, 5, es_static_units + 4 };
static ES_MAYBE_UNUSED const es_str es_str_undef_v = { ES_STR_IMMORTAL, 9, es_static_units + 9 };
static ES_MAYBE_UNUSED const es_str es_str_undefined_text_v = { ES_STR_IMMORTAL, 9, es_static_units + 9 };
static ES_MAYBE_UNUSED int es_thrown_v = 0;
static ES_MAYBE_UNUSED const char *es_thrown_field_v = "";
static ES_MAYBE_UNUSED void *es_pool_v[ES_POOL_CLASSES];
static ES_MAYBE_UNUSED uint32_t es_pooled_v[ES_POOL_CLASSES];
#define es_thrown es_thrown_v
#define es_thrown_field es_thrown_field_v
#define es_pool es_pool_v
#define es_pooled es_pooled_v
#define ES_STR_EMPTY ((es_str *)(uintptr_t)&es_str_empty_v)
#define ES_STR_TRUE ((es_str *)(uintptr_t)&es_str_true_v)
#define ES_STR_FALSE ((es_str *)(uintptr_t)&es_str_false_v)
#define ES_STR_UNDEF ((es_str *)(uintptr_t)&es_str_undef_v)
#define ES_STR_UNDEFINED_TEXT ((es_str *)(uintptr_t)&es_str_undefined_text_v)
#endif
/* ES_STR_UNDEF is undefined as a string value holds it (an array's element that is not there). Its units are
   "undefined", what JS makes of it wherever it becomes a string, so a join or a search for it needs
   nothing more; compared it is itself only, and its fields throw where the module tests for it. */

/* A block of size bytes, its contents unwritten: one of its 16-byte class let go of before, when one is kept.
   A word of the program is a string of a few units or an object of a few fields, made and let go of again and
   again: kept here, each is a pointer popped rather than a trip through the allocator. */
static inline void *es_small_alloc(size_t size) {
    uint32_t k = (uint32_t)((size + 15u) >> 4);
    if (k - 1u < ES_POOL_CLASSES && es_pooled[k - 1u] > 0u) {
        void *p = es_pool[k - 1u];
        es_pool[k - 1u] = *(void **)p;
        es_pooled[k - 1u]--;
        return p;
    }
    return es_alloc(k <= ES_POOL_CLASSES ? (size_t)k << 4 : size);
}
/* A block es_small_alloc gave for size bytes, nothing holding it: kept for the next of its class, or freed when
   as many are kept already. Its first word holds the next one kept while it waits. */
static inline void es_small_free(void *p, size_t size) {
    uint32_t k = (uint32_t)((size + 15u) >> 4);
    if (k - 1u < ES_POOL_CLASSES && es_pooled[k - 1u] < ES_POOL_KEEP) {
        *(void **)p = es_pool[k - 1u];
        es_pool[k - 1u] = p;
        es_pooled[k - 1u]++;
        return;
    }
    ES_FREE(p);
}

/* ToIntegerOrInfinity: NaN is 0, a fraction truncates, -0 is 0. */
static inline double es_to_int(double x) {
    if (x != x) return 0.0;
    x = trunc(x);
    return x == 0.0 ? 0.0 : x;
}
static inline uint32_t es_clamp_len(double x, uint32_t len) {
    return x <= 0.0 ? 0u : x >= (double)len ? len : (uint32_t)x;
}
/* Whether k is an array index (a whole number below 2^32 - 1, -0 the index 0), and which. */
static inline int es_index_key(double k, uint32_t *i) {
    if (!(k >= 0.0 && k <= 4294967294.0) || k != trunc(k)) return 0;
    *i = (uint32_t)k;
    return 1;
}
/* slice's and fill's start or end: from the end when negative, then within [0, len]. */
static inline uint32_t es_rel_index(double x, uint32_t len) {
    double r = es_to_int(x);
    return es_clamp_len(r < 0.0 ? (double)len + r : r, len);
}
