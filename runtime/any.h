/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/any.h: A value of one of several types, which says which it is.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). After every kind of value held by reference: ES_ANY_HAS_* say which the module has. */

/* ---------------------------------------------------------------------------
   One of several types, in the 64 bits of a double: a number as itself, its NaN
   the canonical one, and anything else in the NaNs no arithmetic makes, its
   kind in the top 16 bits and an address or nothing below. 0 is the number 0,
   and lets go of nothing.
   --------------------------------------------------------------------------- */
typedef uint64_t es_any;
#define ES_ANY_TAG(v) ((uint32_t)((v) >> 48))
#define ES_ANY_OF(tag, low) (((uint64_t)(tag) << 48) | (uint64_t)(low))
#define ES_ANY_T_UNDEF 0x7FF9u
#define ES_ANY_T_NULL 0x7FFAu
#define ES_ANY_T_BOOL 0x7FFBu
#define ES_ANY_T_STR 0x7FFCu
#define ES_ANY_T_LIST 0x7FFDu
#define ES_ANY_T_OLIST 0x7FFEu
#define ES_ANY_T_SLIST 0x7FFFu
#define ES_ANY_T_OBJ 0xFFF9u
#define ES_ANY_T_BUF 0xFFFAu
/* An array of values of any type but these (reflist.h, of es_any), and a Set or a Map. */
#define ES_ANY_T_ALIST 0xFFFBu
#define ES_ANY_T_COLL 0xFFFCu
#define ES_ANY_UNDEF ES_ANY_OF(ES_ANY_T_UNDEF, 0u)
#define ES_ANY_NULL ES_ANY_OF(ES_ANY_T_NULL, 0u)
/* A hole in an array of them: undefined, and no other undefined. */
#define ES_ANY_HOLE ES_ANY_OF(ES_ANY_T_UNDEF, 1u)
#define ES_ANY_IS_NUM(v) ((ES_ANY_TAG(v) & 0x7FFFu) - 0x7FF9u > 6u)
/* An array, an object or a typed array; a string is let go of its own way. */
#define ES_ANY_IS_REF(v) (ES_ANY_TAG(v) - 0x7FFDu <= 2u || ES_ANY_TAG(v) - 0xFFF9u <= 3u)
#define ES_ANY_PTR(v) ((void *)(uintptr_t)((v) & 0x0000FFFFFFFFFFFFull))

static inline es_any es_any_num(double v) {
    uint64_t u;
    if (v != v) return ES_ANY_OF(0x7FF8u, 0u);
    memcpy(&u, &v, 8);
    return u;
}
/* A number that may be undefined or null (nil.h), which of them it is kept. */
static inline es_any es_any_nilnum(double v) { return es_num_nil(v, 1) ? ES_ANY_UNDEF : es_num_nil(v, 2) ? ES_ANY_NULL : es_any_num(v); }
static inline es_any es_any_bool(int b) { return b == 2 ? ES_ANY_UNDEF : b == 3 ? ES_ANY_NULL : ES_ANY_OF(ES_ANY_T_BOOL, b ? 1u : 0u); }
static inline es_any es_any_str(es_str *s) {
    return s == ES_STR_UNDEF ? ES_ANY_UNDEF : s == ES_STR_NULL ? ES_ANY_NULL : ES_ANY_OF(ES_ANY_T_STR, (uintptr_t)s);
}
static inline es_any es_any_ref(uint32_t tag, void *p) {
    return (uintptr_t)p == ES_NIL_MAX ? ES_ANY_UNDEF : (uintptr_t)p == ES_NIL_NULL ? ES_ANY_NULL : ES_ANY_OF(tag, (uintptr_t)p);
}

/* As one of the types it may be. TypeScript says which it is where it is read; told wrong, it is what JS's own operators
   would first find there: no number, no text, nothing to read a field of. */
static inline double es_any_as_num(es_any v) { double d; if (!ES_ANY_IS_NUM(v)) return (double)NAN; memcpy(&d, &v, 8); return d; }
static inline int es_any_as_bool(es_any v) { return ES_ANY_TAG(v) == ES_ANY_T_BOOL && (v & 1u) != 0u; }
static inline es_str *es_any_as_str(es_any v) { return ES_ANY_TAG(v) == ES_ANY_T_STR ? (es_str *)ES_ANY_PTR(v) : ES_STR_UNDEF; }
static inline void *es_any_as_ref(es_any v, uint32_t tag) { return ES_ANY_TAG(v) == tag ? ES_ANY_PTR(v) : (void *)(uintptr_t)ES_NIL_MAX; }

/* As the one type an element, a key or a value of it is, nothing kept as that type holds nothing. */
static inline double es_any_to_num(es_any v) { return ES_ANY_TAG(v) == ES_ANY_T_UNDEF ? ES_NUM_UNDEF : ES_ANY_TAG(v) == ES_ANY_T_NULL ? ES_NUM_NULL : es_any_as_num(v); }
static inline int es_any_to_bool(es_any v) { return ES_ANY_TAG(v) == ES_ANY_T_UNDEF ? 2 : ES_ANY_TAG(v) == ES_ANY_T_NULL ? 3 : (int)(v & 1u); }
static inline es_str *es_any_to_str(es_any v) { return ES_ANY_TAG(v) == ES_ANY_T_NULL ? ES_STR_NULL : es_any_as_str(v); }
static inline void *es_any_to_ref(es_any v) { return ES_ANY_IS_REF(v) ? ES_ANY_PTR(v) : ES_ANY_TAG(v) == ES_ANY_T_UNDEF ? (void *)(uintptr_t)ES_NIL_MAX : ES_ANY_TAG(v) == ES_ANY_T_NULL ? (void *)(uintptr_t)ES_NIL_NULL : ES_ANY_PTR(v); }

/* One that may be a boolean or nothing, as one: what is neither is false. */
static inline int es_any_flag(es_any v) { return ES_ANY_TAG(v) == ES_ANY_T_UNDEF ? 2 : ES_ANY_TAG(v) == ES_ANY_T_NULL ? 3 : es_any_as_bool(v); }
#ifdef ES_SHAPES
/* One of any type as what it is said to be, or as undefined where it is not: `nil` whether it may be nothing. */
static inline void *es_any_or_nil(es_any v, void *p, int nil) { return nil && ES_ANY_TAG(v) == ES_ANY_T_NULL ? (void *)(uintptr_t)ES_NIL_NULL : p; }
extern const unsigned char es_shape_is[];
#define ES_SHAPE_FN 1u
#define ES_SHAPE_TUPLE 2u
static inline int es_any_shape_is(es_any v, uint32_t what) { return ES_ANY_TAG(v) == ES_ANY_T_OBJ && (es_shape_is[ES_SHAPE_OF(ES_ANY_PTR(v))] & what) != 0u; }
static inline int es_any_of_shape(es_any v, uint32_t shape) { return ES_ANY_TAG(v) == ES_ANY_T_OBJ && ES_SHAPE_OF(ES_ANY_PTR(v)) == shape; }
static inline void *es_any_as_shape(es_any v, uint32_t shape) { return es_any_of_shape(v, shape) ? ES_ANY_PTR(v) : (void *)(uintptr_t)ES_NIL_MAX; }
static inline void *es_any_as_fn(es_any v) { return es_any_shape_is(v, ES_SHAPE_FN) ? ES_ANY_PTR(v) : (void *)(uintptr_t)ES_NIL_MAX; }
#endif

/* Which of undefined (1) and null (2) it is. */
static inline int es_any_nil(es_any v, int which) {
    return ((which & 1) && ES_ANY_TAG(v) == ES_ANY_T_UNDEF) || ((which & 2) && ES_ANY_TAG(v) == ES_ANY_T_NULL);
}
/* ===: numbers by value, strings by their units, anything else by being the same one. */
static inline int es_any_eq(es_any a, es_any b) {
    if (ES_ANY_IS_NUM(a) && ES_ANY_IS_NUM(b)) return es_any_as_num(a) == es_any_as_num(b);
    if (ES_ANY_TAG(a) == ES_ANY_T_STR && ES_ANY_TAG(b) == ES_ANY_T_STR) return es_str_eq((es_str *)ES_ANY_PTR(a), (es_str *)ES_ANY_PTR(b));
    return a == b;
}
/* SameValueZero: as ===, but that NaN, of one encoding here, is itself. */
static inline int es_any_same(es_any a, es_any b) { return a == b || es_any_eq(a, b); }
static inline int es_any_truth(es_any v) {
    if (ES_ANY_IS_NUM(v)) { double d = es_any_as_num(v); return d < 0.0 || d > 0.0; }
    if (ES_ANY_TAG(v) == ES_ANY_T_STR) return es_str_len((es_str *)ES_ANY_PTR(v)) > 0u;
    if (ES_ANY_TAG(v) == ES_ANY_T_BOOL) return (v & 1u) != 0u;
    return !es_any_nil(v, 3);
}
/* A string of one that is a number, a boolean, a string or nothing: ToString. */
ES_ALLOC_FN es_str *es_any_text(es_any v) {
    if (ES_ANY_IS_NUM(v)) return es_num_str(es_any_as_num(v));
    if (ES_ANY_TAG(v) == ES_ANY_T_STR) return es_retain((es_str *)ES_ANY_PTR(v));
    if (ES_ANY_TAG(v) == ES_ANY_T_BOOL) return es_bool_str((int)(v & 1u));
    return es_retain(es_str_real(ES_ANY_TAG(v) == ES_ANY_T_NULL ? ES_STR_NULL : ES_STR_UNDEF));
}

/* One a caller outside C hands over or takes in memory: its bits, which a NaN's need not keep on their way through a call. */
static inline es_any es_any_in(const double *at) { es_any v; memcpy(&v, at, 8); return v; }
static inline void es_any_out(double *at, es_any v) { memcpy(at, &v, 8); }

static inline es_any es_any_retain(es_any v) {
    /* Every counted value starts with its count (a literal's is never raised). */
    if (ES_ANY_TAG(v) == ES_ANY_T_STR) es_retain((es_str *)ES_ANY_PTR(v));
    else if (ES_ANY_IS_REF(v)) { ES_LIVE(*(uint32_t *)ES_ANY_PTR(v)); ++*(uint32_t *)ES_ANY_PTR(v); }
    return v;
}
#ifdef ES_ANY_HAS_ALIST
struct es_alist;
static inline void es_alist_release(struct es_alist *l);
#endif
static inline void es_any_release(es_any v) {
    switch (ES_ANY_TAG(v)) {
        case ES_ANY_T_STR: es_release((es_str *)ES_ANY_PTR(v)); break;
#ifdef ES_ANY_HAS_LIST
        case ES_ANY_T_LIST: es_list_release((es_list *)ES_ANY_PTR(v)); break;
#endif
#ifdef ES_ANY_HAS_OLIST
        case ES_ANY_T_OLIST: es_olist_release((es_olist *)ES_ANY_PTR(v)); break;
#endif
#ifdef ES_ANY_HAS_SLIST
        case ES_ANY_T_SLIST: es_slist_release((es_slist *)ES_ANY_PTR(v)); break;
#endif
#ifdef ES_ANY_HAS_OBJ
        case ES_ANY_T_OBJ: es_obj_release(ES_ANY_PTR(v)); break;
#endif
#ifdef ES_ANY_HAS_BUF
        case ES_ANY_T_BUF: es_buf_release((es_buf *)ES_ANY_PTR(v)); break;
#endif
#ifdef ES_ANY_HAS_ALIST
        case ES_ANY_T_ALIST: es_alist_release((struct es_alist *)ES_ANY_PTR(v)); break;
#endif
#ifdef ES_ANY_HAS_COLL
        case ES_ANY_T_COLL: es_coll_release((es_coll *)ES_ANY_PTR(v)); break;
#endif
        default: break;
    }
}
static inline void es_any_release_made(es_any v) { es_any_release(v); }
#ifndef ES_CYCLES
static inline void es_any_contents(es_any v, int mode) { (void)mode; es_any_release(v); }
#else
/* cycle.h, of one a value holds: 1 each that may be in a cycle seen; 2 the others let go of. */
static inline void es_any_contents(es_any v, int mode) {
    int node = ES_ANY_TAG(v) == ES_ANY_T_OBJ || ES_ANY_TAG(v) == ES_ANY_T_OLIST || ES_ANY_TAG(v) == ES_ANY_T_ALIST || ES_ANY_TAG(v) == ES_ANY_T_COLL;
    if (mode == 0 || (mode == 2 && !node)) es_any_release(v);
    else if (mode == 1 && node) es_seen(ES_ANY_PTR(v));
}
#endif
