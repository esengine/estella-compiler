/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/strnum.h: Number(s), parseFloat, parseInt, toFixed and toString(radix), in a module that uses one.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs).

   After string.h. It holds no data, as a module sharing the engine's memory may not. */

/* A whole number of any size to 4096 bits, its lowest word first and its highest not 0. */
typedef struct es_big { uint32_t n; uint32_t w[128]; } es_big;
ES_ALLOC_FN void es_big_step(es_big *b, uint32_t by, uint32_t add) {
    uint64_t c = add;
    uint32_t i;
    for (i = 0u; i < b->n; i++) { c += (uint64_t)b->w[i] * by; b->w[i] = (uint32_t)c; c >>= 32; }
    if (c != 0u) b->w[b->n++] = (uint32_t)c;
}
/* Divided by d, what is left over returned. */
ES_ALLOC_FN uint32_t es_big_cut(es_big *b, uint32_t d) {
    uint64_t r = 0u;
    uint32_t i = b->n;
    while (i-- > 0u) { r = (r << 32) | b->w[i]; b->w[i] = (uint32_t)(r / d); r %= d; }
    while (b->n > 0u && b->w[b->n - 1u] == 0u) b->n--;
    return (uint32_t)r;
}
static inline uint32_t es_big_bits(const es_big *b) { return b->n == 0u ? 0u : b->n * 32u - (uint32_t)__builtin_clz(b->w[b->n - 1u]); }
/* 10^k, k at most 9. */
static inline uint32_t es_ten_to(uint32_t k) { uint32_t r = 1u; while (k-- > 0u) r *= 10u; return r; }

/* The number nearest t * 2^(e - 63), its highest bit set and `more` where there is any below it: a half to the even one. */
ES_ALLOC_FN double es_rounded(uint64_t t, int more, int64_t e) {
    int64_t keep = e >= -1022 ? 53 : e + 1075;
    uint64_t kept = 0u, rest = t, half = 1ull << 63, bits;
    double x;
    if (e > 1023) return INFINITY;
    if (keep < 0) return 0.0;
    if (keep > 0) { kept = t >> (64 - keep); rest = t << keep; }
    if (rest > half || (rest == half && (more || (kept & 1u)))) kept++;
    /* One more than the bits kept hold goes on into the exponent, as it should. */
    bits = e >= -1022 ? ((uint64_t)(e + 1022) << 52) + kept : kept;
    memcpy(&x, &bits, 8);
    return x;
}

/* The number the digits from u to end write, times 10^e, with a point among them or none. */
ES_ALLOC_FN double es_digits_num(const uint16_t *u, const uint16_t *end, int64_t e) {
    es_big b;
    const uint16_t *p;
    uint64_t t = 0u;
    int64_t n = 0, over = 0;
    int point = 0, more = 0;
    uint32_t part = 0u, held = 0u, bits, i, shift = 0u;
    for (p = u; p < end; p++) {
        if (*p == '.') { point = 1; continue; }
        if (point) e--;
        if (n == 0 && *p == '0') continue;
        if (++n <= 19) t = t * 10u + (uint64_t)(*p - '0');
    }
    if (n == 0) return 0.0;
    /* A whole number and a power of ten a double holds each: their product or quotient is rounded once. */
    if (n <= 19 && t <= (1ull << 53) && e >= -22 && e <= 22) {
        double x = (double)t, ten = 1.0;
        int64_t k = e < 0 ? -e : e;
        while (k-- > 0) ten *= 10.0;
        return e < 0 ? x / ten : x * ten;
    }
    if (n + e > 310) return INFINITY;
    if (n + e < -323) return 0.0;
    /* Past 800 digits what is left says only whether it is nothing. */
    b.n = 0u;
    n = 0;
    for (p = u; p < end; p++) {
        if (*p == '.' || (n == 0 && *p == '0')) continue;
        if (++n > 800) { over++; if (*p != '0') more = 1; continue; }
        part = part * 10u + (uint32_t)(*p - '0');
        if (++held == 9u) { es_big_step(&b, 1000000000u, part); part = held = 0u; }
    }
    if (held > 0u) es_big_step(&b, es_ten_to(held), part);
    e += over;
    if (e >= 0) for (; e > 0; e -= 9) es_big_step(&b, es_ten_to(e > 9 ? 9u : (uint32_t)e), 0u);
    else {
        /* Moved up by whole words until dividing by 10^-e leaves 64 bits. */
        uint32_t want = (uint32_t)((-e * 3402) >> 10) + 67u;
        bits = es_big_bits(&b);
        if (want > bits) {
            uint32_t by = (want - bits + 31u) / 32u;
            for (i = b.n; i-- > 0u;) b.w[i + by] = b.w[i];
            for (i = 0u; i < by; i++) b.w[i] = 0u;
            b.n += by;
            shift = by * 32u;
        }
        for (; e < 0; e += 9) if (es_big_cut(&b, es_ten_to(e < -9 ? 9u : (uint32_t)-e)) != 0u) more = 1;
    }
    bits = es_big_bits(&b);
    for (t = 0u, i = 0u; i < 3u; i++) {
        uint32_t w = i < b.n ? b.w[b.n - 1u - i] : 0u, z = (uint32_t)__builtin_clz(b.w[b.n - 1u]);
        if (i == 0u) t = (uint64_t)w << (32u + z);
        else if (i == 1u) t |= (uint64_t)w << z;
        else { t |= (uint64_t)w >> (32u - z); if ((uint32_t)((uint64_t)w << z) != 0u) more = 1; }
    }
    for (i = 3u; i < b.n; i++) if (b.w[b.n - 1u - i] != 0u) more = 1;
    return es_rounded(t, more, (int64_t)bits - 1 - (int64_t)shift);
}

/* What JS trims: WhiteSpace and LineTerminator. */
static inline int es_blank(uint32_t c) {
    return c == 32u || (c >= 9u && c <= 13u) || (c >= 160u && (c == 160u || c == 0x1680u || (c >= 0x2000u && c <= 0x200Au)
        || c == 0x2028u || c == 0x2029u || c == 0x202Fu || c == 0x205Fu || c == 0x3000u || c == 0xFEFFu));
}
/* What c is as a digit, 36 where it is none. */
static inline uint32_t es_digit(uint32_t c) {
    return c - '0' < 10u ? c - '0' : (c | 32u) - 'a' < 26u ? (c | 32u) - 'a' + 10u : 36u;
}
static inline const uint16_t *es_digits_end(const uint16_t *p, const uint16_t *end, uint32_t radix) {
    while (p < end && es_digit(*p) < radix) p++;
    return p;
}

/* The longest decimal number from *at on, and where it ends: *at itself and NaN where there is none. */
ES_ALLOC_FN double es_decimal(const uint16_t **at, const uint16_t *end) {
    const uint16_t *p = *at, *from, *stop, *q;
    int minus = 0, digits;
    int64_t e = 0;
    double x;
    if (p < end && (*p == '+' || *p == '-')) minus = *p++ == '-';
    if (end - p >= 8 && p[0] == 'I' && p[1] == 'n' && p[2] == 'f' && p[3] == 'i' && p[4] == 'n' && p[5] == 'i' && p[6] == 't' && p[7] == 'y') {
        *at = p + 8;
        return minus ? -INFINITY : INFINITY;
    }
    from = p;
    stop = es_digits_end(p, end, 10u);
    digits = stop > from;
    if (stop < end && *stop == '.') {
        q = es_digits_end(stop + 1, end, 10u);
        if (digits || q > stop + 1) { digits = 1; stop = q; }
    }
    if (!digits) return (double)NAN;
    *at = stop;
    if (stop < end && (*stop | 32) == 'e') {
        int down = 0;
        p = stop + 1;
        if (p < end && (*p == '+' || *p == '-')) down = *p++ == '-';
        q = es_digits_end(p, end, 10u);
        if (q > p) {
            *at = q;
            for (; p < q; p++) if (e < 100000000000) e = e * 10 + (*p - '0');
            if (down) e = -e;
        }
    }
    x = es_digits_num(from, stop, e);
    return minus ? -x : x;
}

/* The whole number the digits of `radix` from p to end write: exactly rounded for a power of two and for ten; for any
   other as V8 adds it up, which the specification leaves open past 20 digits. */
ES_ALLOC_FN double es_whole(const uint16_t *p, const uint16_t *end, uint32_t radix) {
    if (radix == 10u) return es_digits_num(p, end, 0);
    if ((radix & (radix - 1u)) == 0u) {
        uint64_t t = 0u;
        int64_t n = 0;
        int more = 0;
        for (; p < end; p++) {
            uint32_t d = es_digit(*p), bit = radix >> 1;
            for (; bit != 0u; bit >>= 1) {
                if (n == 0 && (d & bit) == 0u) continue;
                if (n++ < 64) t = (t << 1) | (uint64_t)((d & bit) != 0u); else if ((d & bit) != 0u) more = 1;
            }
        }
        if (n == 0) return 0.0;
        return es_rounded(n < 64 ? t << (64 - n) : t, more, n - 1);
    }
    {
        double x = 0.0;
        while (p < end && *p == '0') p++;
        while (p < end) {
            uint32_t part = 0u, by = 1u;
            while (p < end && by * radix <= 0xFFFFFFFFu / 36u) { part = part * radix + es_digit(*p++); by *= radix; }
            x = x * (double)by + (double)part;
        }
        return x;
    }
}

/* Number(s). */
ES_ALLOC_FN double es_to_number(es_span s) {
    const uint16_t *p = s.u, *end;
    double x;
    if (s.len >= ES_SPAN_NULL) return s.len == ES_SPAN_NULL ? 0.0 : (double)NAN;
    end = p + s.len;
    while (p < end && es_blank(*p)) p++;
    while (p < end && es_blank(end[-1])) end--;
    if (p == end) return 0.0;
    if (end - p > 2 && *p == '0') {
        uint32_t c = p[1] | 32u, radix = c == 'x' ? 16u : c == 'o' ? 8u : c == 'b' ? 2u : 0u;
        if (radix != 0u) return es_digits_end(p + 2, end, radix) == end ? es_whole(p + 2, end, radix) : (double)NAN;
    }
    x = es_decimal(&p, end);
    return p == end ? x : (double)NAN;
}
ES_ALLOC_FN double es_parse_float(es_span s) {
    const uint16_t *p = s.u, *end = p + s.len;
    while (p < end && es_blank(*p)) p++;
    return es_decimal(&p, end);
}
/* parseInt(s, radix), 0 where it is given none. */
ES_ALLOC_FN double es_parse_int(es_span s, double given) {
    const uint16_t *p = s.u, *end = p + s.len, *stop;
    int32_t radix = es_to_i32(given);
    int minus = 0;
    double x;
    while (p < end && es_blank(*p)) p++;
    if (p < end && (*p == '+' || *p == '-')) minus = *p++ == '-';
    if (radix != 0 && (radix < 2 || radix > 36)) return (double)NAN;
    if ((radix == 0 || radix == 16) && end - p >= 2 && p[0] == '0' && (p[1] | 32) == 'x') { p += 2; radix = 16; }
    if (radix == 0) radix = 10;
    stop = es_digits_end(p, end, (uint32_t)radix);
    if (stop == p) return (double)NAN;
    x = es_whole(p, stop, (uint32_t)radix);
    return minus ? -x : x;
}

/* The most units toFixed writes: a sign, 21 digits, a point and 100 more. */
#define ES_FIXED_UNITS 124
/* x.toFixed(digits), digits from 0 to 100: the nearest there is, the larger of two. */
ES_ALLOC_FN es_span es_span_fixed(double x, double digits, uint16_t *out) {
    uint32_t f = digits >= 1.0 ? (uint32_t)digits : 0u, n = 0u, k, at;
    uint16_t back[ES_FIXED_UNITS];
    uint64_t bits, m;
    int e;
    es_big b;
    if (!(fabs(x) < 1e21)) return es_span_num(x, out);
    memcpy(&bits, &x, 8);
    e = (int)((bits >> 52) & 2047u);
    m = (bits & ((1ull << 52) - 1u)) | (e == 0 ? 0u : 1ull << 52);
    e = (e == 0 ? 1 : e) - 1075;
    b.w[0] = (uint32_t)m;
    b.w[1] = (uint32_t)(m >> 32);
    b.n = b.w[1] != 0u ? 2u : b.w[0] != 0u ? 1u : 0u;
    for (k = f; k > 0u; k -= k > 9u ? 9u : k) es_big_step(&b, es_ten_to(k > 9u ? 9u : k), 0u);
    if (e >= 0) es_big_step(&b, 1u << e, 0u);
    else {
        /* Down by -e bits, and up by one where the highest of those was set: x is a half away from no other. */
        uint32_t by = (uint32_t)-e, w = by / 32u, z = by % 32u, h = by - 1u, i;
        uint32_t up = h / 32u < b.n ? (b.w[h / 32u] >> (h % 32u)) & 1u : 0u;
        for (i = 0u; i + w < b.n; i++) b.w[i] = (uint32_t)((((i + w + 1u < b.n ? (uint64_t)b.w[i + w + 1u] : 0u) << 32) | b.w[i + w]) >> z);
        b.n = i;
        while (b.n > 0u && b.w[b.n - 1u] == 0u) b.n--;
        es_big_step(&b, 1u, up);
    }
    while (b.n > 0u) {
        uint32_t part = es_big_cut(&b, 1000000000u);
        for (k = 0u; k < 9u && (b.n > 0u || part > 0u); k++) { back[n++] = (uint16_t)('0' + part % 10u); part /= 10u; }
    }
    while (n <= f) back[n++] = '0';
    at = 0u;
    if (x < 0.0) out[at++] = '-';
    while (n > 0u) {
        out[at++] = back[--n];
        if (n == f && f > 0u) out[at++] = '.';
    }
    return es_span_units(out, at);
}

/* x.toString(radix), radix from 2 to 36: digits as V8 writes them, which the specification leaves open past the point. */
ES_ALLOC_FN es_str *es_radix_str(double x, double given) {
    uint16_t u[2200];
    int32_t radix = (int32_t)given, whole = 1100, part = 1100;
    double v = fabs(x), i, r, delta;
    uint64_t bits;
    if (radix == 10 || !(v <= 1.7976931348623157e308) || v == 0.0) return es_num_str(x);
    i = floor(v);
    r = v - i;
    memcpy(&bits, &v, 8);
    bits++;
    memcpy(&delta, &bits, 8);
    delta = 0.5 * (delta - v);
    if (delta < 4.9406564584124654e-324) delta = 4.9406564584124654e-324;
    if (r >= delta) {
        u[part++] = '.';
        do {
            int32_t d;
            r *= radix;
            delta *= radix;
            d = (int32_t)r;
            u[part++] = (uint16_t)d;
            r -= d;
            if ((r > 0.5 || (r == 0.5 && (d & 1))) && r + delta > 1.0) {
                /* Rounded up, through each digit that is the last one. */
                for (;;) {
                    if (--part == 1100) { i += 1.0; break; }
                    if (u[part] + 1 < radix) { u[part++]++; break; }
                }
                break;
            }
        } while (r >= delta);
        for (int32_t k = 1101; k < part; k++) u[k] = (uint16_t)(u[k] < 10 ? '0' + u[k] : 'a' + u[k] - 10);
    }
    /* Past 2^53 the last digits are no digits of it: written 0, down to where the next would be one. */
    while (i / radix >= 9007199254740992.0) { i /= radix; u[--whole] = '0'; }
    do {
        double left = fmod(i, radix);
        int32_t d = (int32_t)left;
        u[--whole] = (uint16_t)(d < 10 ? '0' + d : 'a' + d - 10);
        i = (i - left) / radix;
    } while (i > 0.0);
    if (x < 0.0) u[--whole] = '-';
    return es_span_str(es_span_units(u + whole, (uint32_t)(part - whole)));
}
