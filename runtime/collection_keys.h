/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/collection_keys.h: A number as a key of a Set or a Map (collection.h), once before every kind of either.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). */

/* SameValueZero on numbers: NaN is NaN, -0 is +0, and a key is stored as +0 where -0 was given, as the spec says. */
static inline double es_key_num(double k) { return k == 0.0 ? 0.0 : k; }
static inline int es_key_num_eq(double a, double b) { return a == b || (a != a && b != b); }
/* An object as a key: itself alone. */
static inline uint32_t es_key_ptr_hash(const void *p) {
    uint64_t u = (uint64_t)(uintptr_t)p;
    u ^= u >> 33;
    u *= 0xff51afd7ed558ccdull;
    u ^= u >> 33;
    return (uint32_t)u;
}
/* The array index a key is, as an object orders its own keys, or -1. */
static inline double es_key_num_place(double k) { return k >= 0.0 && k < 4294967295.0 && k == (double)(uint32_t)k ? k : -1.0; }
/* Equal keys equal: every NaN one hash, and -0 never reaches here (es_key_num). */
static inline uint32_t es_key_num_hash(double k) {
    uint64_t u;
    if (k != k) return 0x7ff80000u;
    memcpy(&u, &k, 8);
    u ^= u >> 33;
    u *= 0xff51afd7ed558ccdull;
    u ^= u >> 33;
    u *= 0xc4ceb9fe1a85ec53ull;
    u ^= u >> 33;
    return (uint32_t)u;
}
