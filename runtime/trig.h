/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/trig.h: The exact trigonometry, when an engine supplies its coefficients (defined before this).
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). */
/* ---------------------------------------------------------------------------
   Trigonometry, SPECIFIED. Math.sin is implementation-defined, so an
   interpreted build and a compiled one may both be right and disagree — which
   for a differential pixel gate is a red frame with no bug behind it.

   These are the same range reduction, the same polynomial and the same ORDER as
   sdk/src/math/exact.ts, line for line. Reordering either side is a change to
   the result, and a differential compares them bit for bit.

   The COEFFICIENTS come from that file, defined before this as ES_PIO2_HI,
   ES_PIO2_LO, ES_TWO_OVER_PI and ES_EXACT_S1..S6, ES_EXACT_C1..C6: what is
   implemented twice here is the structure, which a differential can compare,
   and not fifteen decimals, which retyping only puts at risk.
   --------------------------------------------------------------------------- */

static inline double es_kernel_sin(double x) {
    double z = x * x;
    double r = ES_EXACT_S1 + z * (ES_EXACT_S2
        + z * (ES_EXACT_S3 + z * (ES_EXACT_S4
        + z * (ES_EXACT_S5 + z * ES_EXACT_S6))));
    return x + x * z * r;
}

static inline double es_kernel_cos(double x) {
    double z = x * x;
    double r = ES_EXACT_C1 + z * (ES_EXACT_C2
        + z * (ES_EXACT_C3 + z * (ES_EXACT_C4
        + z * (ES_EXACT_C5 + z * ES_EXACT_C6))));
    return 1.0 - 0.5 * z + z * z * r;
}

/* Math.round's rule, as floor(x + 0.5) rather than es_round: the TS side
   reduces with that same expression, and the two must agree on a tie. */
static inline double es_trig_quadrant(double x, double *r) {
    double n = floor(x * ES_TWO_OVER_PI + 0.5);
    *r = (x - n * ES_PIO2_HI) - n * ES_PIO2_LO;
    double q = fmod(n, 4.0);
    if (q < 0.0) q += 4.0;
    return q;
}

static inline double es_exact_sin(double x) {
    if (!isfinite(x)) return (double)NAN;
    double r;
    double q = es_trig_quadrant(x, &r);
    if (q == 0.0) return es_kernel_sin(r);
    if (q == 1.0) return es_kernel_cos(r);
    if (q == 2.0) return -es_kernel_sin(r);
    return -es_kernel_cos(r);
}

static inline double es_exact_cos(double x) {
    if (!isfinite(x)) return (double)NAN;
    double r;
    double q = es_trig_quadrant(x, &r);
    if (q == 0.0) return es_kernel_cos(r);
    if (q == 1.0) return -es_kernel_sin(r);
    if (q == 2.0) return -es_kernel_cos(r);
    return es_kernel_sin(r);
}

