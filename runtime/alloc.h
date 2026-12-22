/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/alloc.h: Where a module's memory comes from: what counted values and the records a system appends both
   allocate with.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). */
#include <stdlib.h>

/* Out of line: a compiler that follows a fresh block into every caller
   cannot always see each part written before it is read, and warns. */
#if defined(__GNUC__) || defined(__clang__)
#define ES_ALLOC_FN __attribute__((noinline, unused)) static
#ifdef __clang__
#define ES_MAKE_FN __attribute__((unused)) static inline
#else
#define ES_MAKE_FN ES_ALLOC_FN
#endif
#define ES_MAYBE_UNUSED __attribute__((unused))
#elif defined(_MSC_VER)
#define ES_ALLOC_FN __declspec(noinline) static
#define ES_MAKE_FN ES_ALLOC_FN
#define ES_MAYBE_UNUSED
#else
#define ES_ALLOC_FN static
#define ES_MAKE_FN ES_ALLOC_FN
#define ES_MAYBE_UNUSED
#endif

/* Where memory comes from. A module sharing the engine's WebAssembly memory (ES_ENGINE_HEAP) takes it from
   the engine's allocator, which its loader hands it: an allocator of its own would manage the same bytes. */
#ifdef ES_ENGINE_HEAP
__attribute__((import_module("env"), import_name("es_heap_alloc"))) void *es_heap_alloc(size_t n);
__attribute__((import_module("env"), import_name("es_heap_free"))) void es_heap_free(void *p);
#define ES_FREE(p) es_heap_free(p)
#define ES_OUT_OF_MEMORY() __builtin_trap()
static inline ES_MAYBE_UNUSED void *es_alloc(size_t n) { void *p = es_heap_alloc(n); if (!p) ES_OUT_OF_MEMORY(); return p; }
/* n bytes for the old's, the first of them kept: the engine's allocator is not asked to resize. */
static inline ES_MAYBE_UNUSED void *es_regrow(void *p, size_t old, size_t n) {
    void *q = es_alloc(n);
    if (p) { memcpy(q, p, old < n ? old : n); es_heap_free(p); }
    return q;
}
#else
#define ES_FREE(p) free(p)
#define ES_OUT_OF_MEMORY() abort()
static inline ES_MAYBE_UNUSED void *es_alloc(size_t n) { void *p = malloc(n); if (!p) ES_OUT_OF_MEMORY(); return p; }
static inline ES_MAYBE_UNUSED void *es_regrow(void *p, size_t old, size_t n) {
    void *q = realloc(p, n);
    (void)old;
    if (!q) ES_OUT_OF_MEMORY();
    return q;
}
#endif
