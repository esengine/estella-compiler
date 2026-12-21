/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/nil.h: undefined and null as a number or a boolean that may be either holds them.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). */

/* ---------------------------------------------------------------------------
   A `number | undefined | null` is a double: undefined and null are two NaN bit
   patterns no arithmetic makes (a computed NaN carries no payload), told apart
   by their bits. Only a value typed so ever holds one: read as a number it goes
   through es_num_of first, so arithmetic never meets a payload to pass on. A
   boolean that may be either is an int, 2 for undefined and 3 for null.
   --------------------------------------------------------------------------- */
#define ES_NUM_UNDEF_BITS 0x7ff8000000000baeull
#define ES_NUM_NULL_BITS 0x7ff8000000000bafull
static inline uint64_t es_bits(double v) { uint64_t u; memcpy(&u, &v, 8); return u; }
static inline double es_of_bits(uint64_t u) { double v; memcpy(&v, &u, 8); return v; }
#define ES_NUM_UNDEF es_of_bits(ES_NUM_UNDEF_BITS)
#define ES_NUM_NULL es_of_bits(ES_NUM_NULL_BITS)
/* which: 1 undefined, 2 null, 3 either. */
static inline int es_num_nil(double v, int which) {
    uint64_t u = es_bits(v);
    return which == 3 ? u - ES_NUM_UNDEF_BITS < 2u : u == (which == 1 ? ES_NUM_UNDEF_BITS : ES_NUM_NULL_BITS);
}
static inline int es_bool_nil(int v, int which) { return which == 3 ? v >= 2 : v == which + 1; }
/* ToNumber: undefined is NaN, null is 0. */
static inline double es_num_of(double v) {
    uint64_t u = es_bits(v);
    return u == ES_NUM_UNDEF_BITS ? (double)NAN : u == ES_NUM_NULL_BITS ? 0.0 : v;
}
/* ===: each nil is itself only, and NaN is not itself. */
static inline int es_num_same(double a, double b) { return a == b || (es_num_nil(a, 3) && es_bits(a) == es_bits(b)); }
