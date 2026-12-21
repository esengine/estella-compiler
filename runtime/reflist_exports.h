/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/reflist_exports.h: What a caller outside C makes and reads an array of counted elements with: a template, as reflist.h.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). */
/* An array for a caller, of the kind reflist.h was written in for (the same ES_RL, ES_RL_ELEM,
   ES_RL_RETAIN and ES_RL_RELEASE, defined first and undefined at the end): made with
   <ES_RL>_alloc (n elements, each a hole, written through <ES_RL>_data with
   <ES_RL>_put, which counts the element), its keys beside read through
   <ES_RL>_prop_key / _value. */
#define ES_RL_PASTE2(a, b) a##b
#define ES_RL_PASTE(a, b) ES_RL_PASTE2(a, b)
#define ES_RL_F(name) ES_RL_PASTE(ES_RL, _##name)
ES_EXPORT ES_RL *ES_RL_F(alloc)(uint32_t n) { ES_RL *l = ES_RL_F(new)(n); ES_RL_F(grow)(l, n); return l; }
ES_EXPORT void ES_RL_F(put)(ES_RL *l, uint32_t i, ES_RL_ELEM v) { ES_RL_ELEM old = l->data[i]; l->data[i] = ES_RL_IS(v) ? ES_RL_RETAIN(v) : ES_RL_NONE; ES_RL_RELEASE(old); }
ES_EXPORT ES_RL_ELEM *ES_RL_F(data)(ES_RL *l) { return l->data; }
ES_EXPORT uint32_t ES_RL_F(size)(ES_RL *l) { return l->len; }
ES_EXPORT uint32_t ES_RL_F(props)(ES_RL *l) { return l->nprops; }
ES_EXPORT double ES_RL_F(prop_key)(ES_RL *l, uint32_t j) { return l->props[j].key; }
ES_EXPORT ES_RL_ELEM ES_RL_F(prop_value)(ES_RL *l, uint32_t j) { return l->props[j].value; }
ES_EXPORT void ES_RL_F(drop)(ES_RL *l) { ES_RL_F(release)(l); }
#undef ES_RL_F
#undef ES_RL_PASTE
#undef ES_RL_PASTE2
#undef ES_RL
#undef ES_RL_ELEM
#undef ES_RL_RETAIN
#undef ES_RL_RELEASE
#undef ES_RL_NONE
#undef ES_RL_IS
