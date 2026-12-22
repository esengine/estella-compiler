/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/numtext.h: Number::toString, as code units written where the caller has room.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). */

/* The most units a number is written in, and room to spare: -0.0000012345678901234567. */
#define ES_NUM_UNITS 32

#ifdef ES_ENGINE_HEAP
/* Number::toString by the engine's JS (String(x)), written onto the engine's heap as a string of count 1: the
   powers of ten are data, which a module sharing the engine's memory may not hold. */
__attribute__((import_module("env"), import_name("es_heap_num_str"))) es_str *es_heap_num_str(double x);
ES_ALLOC_FN uint32_t es_num_units(double x, uint16_t *out) {
    es_str *h = es_heap_num_str(x);
    uint32_t n = h->len;
    memcpy(out, h->u, (size_t)n * 2u);
    ES_FREE(h);
    return n;
}
#else
/* The top 128 bits of 10^k, k from -292 to 324, rounded up where they are not all of it: every 27th, the powers of
   five between, and by two bits each what the product of the two is off by (0 one less, 2 one more). */
static const uint64_t es_ten_base[23][2] = {
    { 0xFF77B1FCBEBCDC4Full, 0x25E8E89C13BB0F7Bull }, { 0xCE5D73FF402D98E3ull, 0xFB0A3D212DC81290ull },
    { 0xA6B34AD8C9DFC06Full, 0xF42FAA48C0EA481Full }, { 0x86A8D39EF77164BCull, 0xAE5DFF9C02033198ull },
    { 0xD98DDAEE19068C76ull, 0x3BADD624DD9B0958ull }, { 0xAFBD2350644EEACFull, 0xE5D1929EF90898FBull },
    { 0x8DF5EFABC5979C8Full, 0xCA8D3FFA1EF463C2ull }, { 0xE55990879DDCAABDull, 0xCC420A6A101D0516ull },
    { 0xB94470938FA89BCEull, 0xF808E40E8D5B3E6Aull }, { 0x95A8637627989AADull, 0xDDE7001379A44AA9ull },
    { 0xF1C90080BAF72CB1ull, 0x5324C68B12DD6339ull }, { 0xC350000000000000ull, 0x0000000000000000ull },
    { 0x9DC5ADA82B70B59Dull, 0xF020000000000000ull }, { 0xFEE50B7025C36A08ull, 0x02F236D04753D5B5ull },
    { 0xCDE6FD5E09ABCF26ull, 0xED4C0226B55E6F87ull }, { 0xA6539930BF6BFF45ull, 0x84DB8346B786151Dull },
    { 0x865B86925B9BC5C2ull, 0x0B8A2392BA45A9B3ull }, { 0xD910F7FF28069DA4ull, 0x1B2BA1518094DA05ull },
    { 0xAF58416654A6BABBull, 0x387AC8D1970027B3ull }, { 0x8DA471A9DE737E24ull, 0x5CEAECFED289E5D3ull },
    { 0xE4D5E82392A40515ull, 0x0FABAF3FEAA5334Bull }, { 0xB8DA1662E7B00A17ull, 0x3D6A751F3B936244ull },
    { 0x95527A5202DF0CCBull, 0x0F37801E0C43EBC9ull } };
static const uint64_t es_five[27] = {
    1ull, 5ull, 25ull, 125ull, 625ull,
    3125ull, 15625ull, 78125ull, 390625ull, 1953125ull,
    9765625ull, 48828125ull, 244140625ull, 1220703125ull, 6103515625ull,
    30517578125ull, 152587890625ull, 762939453125ull, 3814697265625ull, 19073486328125ull,
    95367431640625ull, 476837158203125ull, 2384185791015625ull, 11920928955078125ull, 59604644775390625ull,
    298023223876953125ull, 1490116119384765625ull };
static const uint32_t es_ten_fix[39] = {
    0xA965AA59u, 0xA95AAA9Au, 0xAA5AA6AAu, 0xAAAA996Au, 0xA5A6AAA6u, 0x50415106u, 0xA5154114u, 0x5965995Au,
    0xAA565559u, 0x5A559556u, 0xA6AAA999u, 0xA6959A96u, 0xAA695AAAu, 0x6AA9AA9Au, 0xA9AAAAAAu, 0x5654516Au,
    0x95556955u, 0x5665696Au, 0x55555559u, 0x55555555u, 0x55555555u, 0x6A555555u, 0x699AAAA9u, 0x9A9A9665u,
    0xAAAAA6AAu, 0xA59996A9u, 0x6965566Au, 0x15555595u, 0xA9556555u, 0xAA9A69AAu, 0x55865AA6u, 0x55454555u,
    0xA9A695A4u, 0x6956AA96u, 0x695AAA66u, 0xAA69656Au, 0xAAAAAAAAu, 0x6A6A655Au, 0x0002AAA9u };

static inline uint64_t es_mul64(uint64_t a, uint64_t b, uint64_t *lo) {
    uint64_t al = (uint32_t)a, ah = a >> 32, bl = (uint32_t)b, bh = b >> 32;
    uint64_t ll = al * bl, m = ah * bl + (ll >> 32), n = al * bh + (uint32_t)m;
    *lo = (n << 32) | (uint32_t)ll;
    return ah * bh + (m >> 32) + (n >> 32);
}
/* floor(log2(10^e)). */
static inline int es_log2_ten(int e) { return (e * 1741647) >> 19; }
static inline void es_ten(int k, uint64_t *hi, uint64_t *lo) {
    int i = (k + 292) / 27, off = (k + 292) % 27, at = k + 292, down, d;
    uint64_t n1, n0, m1, m0;
    *hi = es_ten_base[i][0];
    *lo = es_ten_base[i][1];
    if (off == 0) return;
    down = es_log2_ten(k) - es_log2_ten(k - off) - off;
    m1 = es_mul64(*lo, es_five[off], &m0);
    n1 = es_mul64(*hi, es_five[off], &n0);
    n0 += m1;
    if (n0 < m1) n1++;
    *hi = (n0 >> down) | (n1 << (64 - down));
    *lo = (m0 >> down) | (n0 << (64 - down));
    d = (int)((es_ten_fix[at >> 4] >> (2 * (at & 15))) & 3u) - 1;
    if (d > 0) { if (++*lo == 0u) ++*hi; } else if (d < 0) { if ((*lo)-- == 0u) --*hi; }
}
/* g * c, its top 64 bits, the last of them set where anything below it is. */
static inline uint64_t es_odd(uint64_t hi, uint64_t lo, uint64_t c) {
    uint64_t x0, y0, x1 = es_mul64(lo, c, &x0), y1 = es_mul64(hi, c, &y0);
    y0 += x1;
    if (y0 < x1) y1++;
    return y1 | (uint64_t)(y0 > 1u);
}
/* The digits of v, least in the last of its places. */
static inline uint32_t es_digits(uint32_t v, uint16_t *out) {
    uint32_t n = v < 10u ? 1u : v < 100u ? 2u : v < 1000u ? 3u : v < 10000u ? 4u : v < 100000u ? 5u : v < 1000000u ? 6u
        : v < 10000000u ? 7u : v < 100000000u ? 8u : v < 1000000000u ? 9u : 10u, j;
    for (j = n; j > 0u; v /= 10u) out[--j] = (uint16_t)('0' + v % 10u);
    return n;
}
/* Of one below 10^18. */
static inline uint32_t es_digits64(uint64_t v, uint16_t *out) {
    uint32_t hi, lo, n, j;
    if (v < 4294967296u) return es_digits((uint32_t)v, out);
    hi = (uint32_t)(v / 1000000000u);
    lo = (uint32_t)(v - (uint64_t)hi * 1000000000u);
    n = es_digits(hi, out);
    for (j = 9u; j > 0u; lo /= 10u) out[n + --j] = (uint16_t)('0' + lo % 10u);
    return n + 9u;
}
/* The fewest digits that read back as the double of these bits (finite, above 0), of those the nearest: *k the power of
   ten they are times. Schubfach (Giulietti): the ends of what rounds to it and itself, scaled by one power of ten so
   that one or two whole numbers may lie between. */
static uint64_t es_shortest(uint64_t bits, int *k) {
    uint64_t frac = bits & 0xFFFFFFFFFFFFFull, c, cb, hi, lo, vl, v, vr, s, sp;
    int e = (int)(bits >> 52), q, near_, h, odd, up, wide;
    c = e ? frac | 0x10000000000000ull : frac;
    q = (e ? e : 1) - 1075;
    /* A power of two's neighbour below is half as far. */
    near_ = frac == 0u && e > 1;
    cb = c << 2;
    odd = (int)(c & 1u);
    *k = (q * 1262611 - (near_ ? 524031 : 0)) >> 22;
    h = q + es_log2_ten(-*k) + 1;
    es_ten(-*k, &hi, &lo);
    vl = es_odd(hi, lo, (cb - 2u + (uint64_t)near_) << h) + (uint64_t)odd;
    v = es_odd(hi, lo, cb << h);
    vr = es_odd(hi, lo, (cb + 2u) << h) - (uint64_t)odd;
    s = v >> 2;
    if (s >= 10u) {
        sp = s / 10u;
        up = vl <= 40u * sp;
        wide = 40u * sp + 40u <= vr;
        if (up != wide) { ++*k; return sp + (uint64_t)wide; }
    }
    up = vl <= 4u * s;
    wide = 4u * s + 4u <= vr;
    if (up != wide) return s + (uint64_t)wide;
    return s + (uint64_t)(v > 4u * s + 2u || (v == 4u * s + 2u && (s & 1u)));
}
static inline uint32_t es_word(uint16_t *out, const char *c) {
    uint32_t n = 0;
    for (; c[n]; n++) out[n] = (uint16_t)(unsigned char)c[n];
    return n;
}
/* Number::toString of x at out: how many units. */
ES_ALLOC_FN uint32_t es_num_units(double x, uint16_t *out) {
    uint16_t d[20];
    uint64_t bits;
    uint32_t o = 0u, nd, i;
    int k, n;
    if (x != x) return es_word(out, "NaN");
    if (x < 0.0) { out[o++] = '-'; x = -x; }
    if (x < 9007199254740992.0) {
        uint64_t v = (uint64_t)x;
        /* Whole: JS takes no exponent below 1e21, and every one of its digits is needed to read it back. */
        if ((double)v == x) return o + es_digits64(v, out + o);
    }
    if (isinf(x)) return o + es_word(out + o, "Infinity");
    memcpy(&bits, &x, 8);
    nd = es_digits64(es_shortest(bits, &k), d);
    /* The point goes after the first n digits. */
    n = (int)nd + k;
    while (nd > 1u && d[nd - 1u] == '0') nd--;
    if (n > 0 && n <= 21) {
        for (i = 0; i < nd; i++) { if ((int)i == n) out[o++] = '.'; out[o++] = d[i]; }
        for (; (int)i < n; i++) out[o++] = '0';
    } else if (n > -6 && n <= 0) {
        out[o++] = '0';
        out[o++] = '.';
        for (; n < 0; n++) out[o++] = '0';
        for (i = 0; i < nd; i++) out[o++] = d[i];
    } else {
        out[o++] = d[0];
        if (nd > 1u) {
            out[o++] = '.';
            for (i = 1; i < nd; i++) out[o++] = d[i];
        }
        out[o++] = 'e';
        out[o++] = n > 0 ? '+' : '-';
        o += es_digits((uint32_t)(n > 0 ? n - 1 : 1 - n), out + o);
    }
    return o;
}
#endif
