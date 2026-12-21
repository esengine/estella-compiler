/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/table_exports.h: Sets, Maps and tables (collection.h) for a caller, written in once per kind one hands over.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). */

/* ES_TB is the kind, ES_TB_KEY and ES_TB_VAL what an entry is, the last where ES_TB_HAS_VALUE. An entry crosses in 16 bytes, its key and then its
   value eight on: put counts what it is given, read lends what it answers. Its places are read from 0: 0 where there
   are no more, 1 an entry, 2 one deleted. give puts a table in an object's field, which counts it. */
#define ES_TB_PASTE2(a, b) a##b
#define ES_TB_PASTE(a, b) ES_TB_PASTE2(a, b)
#define ES_TB_F(name) ES_TB_PASTE(ES_TB, _##name)
ES_EXPORT ES_TB *ES_TB_F(make)(void) { return ES_TB_F(new)(); }
ES_EXPORT void ES_TB_F(put)(ES_TB *c, const void *at) {
    ES_TB_KEY k;
    memcpy(&k, at, sizeof k);
#if ES_TB_HAS_VALUE
    {
        ES_TB_VAL v;
        memcpy(&v, (const unsigned char *)at + 8, sizeof v);
        ES_TB_F(set)(c, k, v);
    }
#else
    ES_TB_F(add)(c, k);
#endif
}
ES_EXPORT int ES_TB_F(read)(ES_TB *c, uint32_t i, void *at) {
    if (i >= c->n) return 0;
    if (!c->alive[i]) return 2;
    memcpy(at, &c->keys[i], sizeof(ES_TB_KEY));
#if ES_TB_HAS_VALUE
    memcpy((unsigned char *)at + 8, &c->vals[i], sizeof(ES_TB_VAL));
#endif
    return 1;
}
ES_EXPORT void ES_TB_F(give)(void *o, uint32_t k, ES_TB *v) {
    ES_TB **at = (ES_TB **)((unsigned char *)o + 16u + 8u * k), *old = *at;
    *at = ES_TB_F(retain)(v);
    ES_TB_F(release)(old);
}
ES_EXPORT void ES_TB_F(drop)(ES_TB *c) { ES_TB_F(release)(c); }
#undef ES_TB_F
#undef ES_TB_PASTE
#undef ES_TB_PASTE2
#undef ES_TB
#undef ES_TB_KEY
#undef ES_TB_VAL
#undef ES_TB_HAS_VALUE
