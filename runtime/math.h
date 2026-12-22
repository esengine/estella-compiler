/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/math.h: The Math operations ECMAScript specifies exactly, written out where libm differs, and JS's integer operators.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). */
/* ---------------------------------------------------------------------------
   Math. Only the operations ECMAScript specifies EXACTLY are in the subset, but
   "exactly specified" is not the same as "what libm does" — three of them
   differ, and each difference is one bit of one pixel that would take a day to
   find. So each is written out rather than forwarded.
   --------------------------------------------------------------------------- */
static inline double es_abs(double x) { return fabs(x); }
static inline double es_floor(double x) { return floor(x); }
static inline double es_ceil(double x) { return ceil(x); }
static inline double es_trunc(double x) { return trunc(x); }
static inline double es_sqrt(double x) { return sqrt(x); }

/* ES_EXACT_TRIG: the exact trigonometry (trig.h) goes here, where an engine supplies its coefficients. */
/* Math.sign returns x itself for NaN and for both zeroes, so the sign of zero
   survives — and the sign of zero is a distinct bit pattern in the image. */
static inline double es_sign(double x) {
    if (isnan(x) || x == 0.0) return x;
    return x > 0.0 ? 1.0 : -1.0;
}

/* C's round() breaks ties AWAY from zero; ECMAScript breaks them toward +Inf.
   And floor(x + 0.5) — the usual fix — is wrong for the double just below 0.5,
   where the addition itself rounds up to 1. Subtracting the floor is exact for
   every finite x, so the comparison sees the true fraction. */
static inline double es_round(double x) {
    if (!isfinite(x) || x == 0.0) return x;
    double f = floor(x);
    double r = (x - f) < 0.5 ? f : f + 1.0;
    /* Math.round(-0.2) is -0, and -0 is not the same bytes as +0. */
    return (r == 0.0 && x < 0.0) ? -0.0 : r;
}

/* fmin/fmax return the non-NaN operand and are free to pick either zero;
   Math.min/max propagate NaN and distinguish -0 from +0. */
static inline double es_min(double a, double b) {
#ifdef __wasm__
    /* The instruction is Math.min: a NaN for either, and -0 under 0. */
    return __builtin_wasm_min_f64(a, b);
#endif
    if (isnan(a) || isnan(b)) return (double)NAN;
    if (a == b) return signbit(a) ? a : b;
    return a < b ? a : b;
}
static inline double es_max(double a, double b) {
#ifdef __wasm__
    return __builtin_wasm_max_f64(a, b);
#endif
    if (isnan(a) || isnan(b)) return (double)NAN;
    if (a == b) return signbit(a) ? b : a;
    return a > b ? a : b;
}

/* JS % on doubles is the truncated remainder, which is fmod. Two whole numbers
   within 2^53 take the integer remainder, the same number, with fmod's -0 for
   a negative dividend divided exactly; fmod is a library call. */
static inline double es_rem(double a, double b) {
    /* Both of 32 bits, as most are: a divide by a constant is then a product. */
    if (a > 0.0 && a < 4294967296.0 && b > 0.0 && b < 4294967296.0) {
        uint32_t x = (uint32_t)a, y = (uint32_t)b;
        if ((double)x == a && (double)y == b) return (double)(x % y);
    }
    if (a >= -9007199254740992.0 && a <= 9007199254740992.0 && b >= -9007199254740992.0 && b <= 9007199254740992.0
        && b != 0.0 && (double)(int64_t)a == a && (double)(int64_t)b == b) {
        int64_t r = (int64_t)a % (int64_t)b;
        return r == 0 && (a < 0.0 || signbit(a)) ? -0.0 : (double)r;
    }
    return fmod(a, b);
}

/* ---------------------------------------------------------------------------
   Integers. JS has none: `a | b` takes each operand through ToInt32 —
   truncate, wrap modulo 2^32, NaN and the infinities to 0 — and gives back a
   number. C's casts are undefined outside the range, and a signed shift or a
   signed overflow is too, so each step is done on uint32_t, where wrapping is
   the definition, and turned signed by arithmetic rather than by a cast.
   --------------------------------------------------------------------------- */
/* ToUint32 of what no int64 holds: out of line, as next to nothing comes to it, and it is written in every place that does. */
#if defined(__GNUC__) || defined(__clang__)
__attribute__((noinline, cold, unused))
#endif
static uint32_t es_u32_far(double x) {
    double m;
    if (!isfinite(x)) return 0u;
    m = fmod(trunc(x), 4294967296.0);
    if (m < 0.0) m += 4294967296.0;
    return (uint32_t)m;
}
static inline uint32_t es_u32(double x) {
#ifdef __wasm__
    /* What is left of the point under 2^51, added to 2^52 + 2^51, has its low 32 bits in the double's own. WebAssembly's
       conversions to an integer cost more: each is checked for what it cannot hold. NaN goes the long way. */
    double t = trunc(x);
    uint64_t u;
    if (!(fabs(t) < 2251799813685248.0)) return es_u32_far(x);
    t += 6755399441055744.0;
    memcpy(&u, &t, 8);
    return (uint32_t)u;
#else
    /* Below 2^63 either way, the int64 truncation's low 32 bits are ToUint32's answer, negatives included:
       two's complement is the same arithmetic modulo 2^32. One instruction where fmod was a call. */
    return x > -9223372036854775808.0 && x < 9223372036854775808.0 ? (uint32_t)(uint64_t)(int64_t)x : es_u32_far(x);
#endif
}
/* The int32_t with u's bits: by memcpy, as a cast of a uint32_t past INT32_MAX
   is implementation-defined. */
static inline int32_t es_i32_bits(uint32_t u) { int32_t r; memcpy(&r, &u, 4); return r; }

/* Each operator on its operands' 32 bits, ToUint32 already taken (es_u32 of a
   double, a cast of an integer): the emitter computes them as integers and
   makes a double of the answer only where a double is wanted (reprs.ts). */
static inline int32_t es_or(uint32_t a, uint32_t b) { return es_i32_bits(a | b); }
static inline int32_t es_and(uint32_t a, uint32_t b) { return es_i32_bits(a & b); }
static inline int32_t es_xor(uint32_t a, uint32_t b) { return es_i32_bits(a ^ b); }
static inline int32_t es_shl(uint32_t a, uint32_t b) { return es_i32_bits(a << (b & 31u)); }
static inline uint32_t es_shr(uint32_t a, uint32_t b) { return a >> (b & 31u); }
/* An arithmetic shift, without shifting a negative int: the sign bits it
   brings in are written by hand. */
static inline int32_t es_sar(uint32_t u, uint32_t b) {
    uint32_t s = b & 31u;
    uint32_t r = u >> s;
    if ((u & 0x80000000u) && s) r |= ~(0xffffffffu >> s);
    return es_i32_bits(r);
}
static inline int32_t es_imul(uint32_t a, uint32_t b) { return es_i32_bits(a * b); }
static inline int32_t es_clz32(uint32_t u) {
    int32_t n = 0;
    if (u == 0u) return 32;
    while (!(u & 0x80000000u)) { u <<= 1; n += 1; }
    return n;
}
/* Annex F makes a double too large for a float an infinity, as JS does. */
static inline double es_fround(double x) { return (double)(float)x; }

/* ---------------------------------------------------------------------------
   Typed arrays. An index names an element only when it is a whole number in
   [0, length) — -0 included, as JS's property key "0"; any other reads
   undefined, which is NaN in arithmetic, and writes nothing. A store converts
   as the constructor does: ToInt32 and wrap for the integer arrays, nearest
   float, or ToUint8Clamp's round-half-to-even.
   --------------------------------------------------------------------------- */
/* The whole-number test is a round trip through uint32_t, defined once the
   range test has passed: trunc() is a library call on baseline x86-64. */
static inline int es_at(double i, uint32_t n) {
    uint32_t k;
    if (!(i >= 0.0 && i < 4294967296.0)) return 0;
    k = (uint32_t)i;
    return k < n && (double)k == i;
}
/* A parallel loop runs its passes on several threads when it has this many,
   or this many with a loop inside each; a build may set either. */
#ifndef ES_PARALLEL_MIN
#define ES_PARALLEL_MIN 4096
#endif
#ifndef ES_PARALLEL_MIN_NESTED
#define ES_PARALLEL_MIN_NESTED 16
#endif
/* Two arrays that share no byte: compared as integers, which unrelated pointers may be. */
static inline int es_disjoint(const void *a, size_t an, const void *b, size_t bn) {
    uintptr_t p = (uintptr_t)a, q = (uintptr_t)b;
    return p + an <= q || q + bn <= p;
}
/* A length as an int64: through a function, so comparing it with a constant
   it cannot equal (a.length === -1) is no -Wtype-limits warning but false. */
static inline int64_t es_len64(uint32_t n) { return (int64_t)n; }
/* A 32-bit integer (a bitwise operator's answer) as an int64, through a function for the same reason:
   `(x >>> y) != -1` is always true in JS too, and C need not warn of it. */
static inline int64_t es_w64(int64_t x) { return x; }
/* A whole number as a double, through a function: GCC 16 folds 0.0 - (double)i to -(double)i, which is
   -0 where JS (and the C standard) give +0 for i == 0. A call it does not see through as one expression. */
static inline double es_i2d(int64_t i) { return (double)i; }
/* A speculated local's guard: a whole number within 2^52, never NaN or -0. */
static inline int es_guard_whole(double x) {
    return x >= -4503599627370496.0 && x <= 4503599627370496.0 && (double)(int64_t)x == x && !(x == 0.0 && signbit(x));
}
/* A counted loop's entry test: the counter is a whole number an index can be. */
static inline int es_isidx(double i) { return i >= 0.0 && i < 4294967296.0 && (double)(uint32_t)i == i; }
/* es_ld/es_st test each access; es_lx/es_sx are the accesses a counted loop
   proved inside the array before it began (loops.ts). */
#define ES_ARRAY(T, ELEM, STORE, ZERO) \
    static inline double es_ld_##ELEM(const T *p, uint32_t n, double i) { \
        return es_at(i, n) ? (double)p[(uint32_t)i] : (double)NAN; } \
    static inline void es_st_##ELEM(T *p, uint32_t n, double i, double v) { \
        if (es_at(i, n)) p[(uint32_t)i] = STORE; } \
    static inline double es_lx_##ELEM(const T *p, int64_t k) { return (double)p[k]; } \
    static inline void es_sx_##ELEM(T *p, int64_t k, double v) { p[k] = STORE; } \
    static inline double es_ldk_##ELEM(const T *p, uint32_t n, int64_t k) { \
        return (uint64_t)k < n ? (double)p[k] : (double)NAN; } \
    static inline void es_stk_##ELEM(T *p, uint32_t n, int64_t k, double v) { \
        if ((uint64_t)k < n) p[k] = STORE; } \
    static inline T es_raw_##ELEM(const T *p, uint32_t n, double i) { return es_at(i, n) ? p[(uint32_t)i] : ZERO; } \
    static inline T es_rawk_##ELEM(const T *p, uint32_t n, int64_t k) { return (uint64_t)k < n ? p[k] : ZERO; } \
    static inline void es_wraw_##ELEM(T *p, uint32_t n, double i, T v) { if (es_at(i, n)) p[(uint32_t)i] = v; } \
    static inline void es_wrawk_##ELEM(T *p, uint32_t n, int64_t k, T v) { if ((uint64_t)k < n) p[k] = v; }
static inline uint8_t es_clamp8(double v) {
    double f;
    if (!(v > 0.0)) return 0u;
    if (v >= 255.0) return 255u;
    f = floor(v);
    if (f + 0.5 < v) return (uint8_t)(f + 1.0);
    if (v < f + 0.5) return (uint8_t)f;
    return (uint8_t)(fmod(f, 2.0) == 0.0 ? f : f + 1.0);
}
/* The signed stores write the same bits the unsigned conversion makes; C's
   own conversion to a narrower signed type is implementation-defined. */
/* ToInt32 for the store to an Int32Array: one test for the values it holds. */
static inline int32_t es_to_i32(double v) {
    if (v >= -2147483648.0 && v < 2147483648.0) return (int32_t)v;
    return es_i32_bits(es_u32(v));
}
static inline int16_t es_i16_bits(uint32_t u) { uint16_t h = (uint16_t)u; int16_t r; memcpy(&r, &h, 2); return r; }
static inline int8_t es_i8_bits(uint32_t u) { uint8_t h = (uint8_t)u; int8_t r; memcpy(&r, &h, 1); return r; }
/* An integer's store to each integer array but the clamped one, from its 32 bits
   (ToUint32 already taken): what the double store makes of the same number. */
static inline int32_t es_wrap_i32(uint32_t u) { return es_i32_bits(u); }
static inline uint32_t es_wrap_u32(uint32_t u) { return u; }
static inline int16_t es_wrap_i16(uint32_t u) { return es_i16_bits(u); }
static inline uint16_t es_wrap_u16(uint32_t u) { return (uint16_t)u; }
static inline int8_t es_wrap_i8(uint32_t u) { return es_i8_bits(u); }
static inline uint8_t es_wrap_u8(uint32_t u) { return (uint8_t)u; }
/* ZERO is what the store would make of the NaN an outside read gives. */
ES_ARRAY(double, f64, v, (double)NAN)
ES_ARRAY(float, f32, (float)v, (float)NAN)
ES_ARRAY(int32_t, i32, es_to_i32(v), 0)
ES_ARRAY(uint32_t, u32, es_u32(v), 0u)
ES_ARRAY(int16_t, i16, es_i16_bits(es_u32(v)), 0)
ES_ARRAY(uint16_t, u16, (uint16_t)es_u32(v), 0u)
ES_ARRAY(int8_t, i8, es_i8_bits(es_u32(v)), 0)
ES_ARRAY(uint8_t, u8, (uint8_t)es_u32(v), 0u)
ES_ARRAY(uint8_t, u8c, es_clamp8(v), 0u)
