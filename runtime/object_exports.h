/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/object_exports.h: What a caller outside C makes objects with, and learns a throw by.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). */
/* Objects for a caller: es_obj_new gives one of n fields of the kind-th shape (each
   8 bytes after a 16-byte head, written by the caller; an array or object in a field
   is put there with es_obj_put_*, which counts it), es_undefined the one undefined is;
   one a function returns is the caller's, dropped with es_obj_drop. es_take_thrown
   says whether the call just made threw (1 a read, 2 a write, of a field of
   undefined) and forgets it; es_thrown_name names the field.
   es_obj_drops, what lets go of each shape's fields by its place, is the module's own,
   defined before this. */
ES_EXPORT void *es_obj_new(uint32_t n, uint32_t kind) { return es_obj_alloc(16u + 8u * (size_t)n, es_obj_drops[kind]); }
ES_EXPORT void es_obj_put_obj(void *o, uint32_t k, void *v) { void **at = (void **)((unsigned char *)o + 16u + 8u * k); void *old = *at; *at = es_obj_retain(v); es_obj_release(old); }
ES_EXPORT void *es_undefined(void) { return ES_UNDEF; }
ES_EXPORT void es_obj_drop(void *o) { es_obj_release(o); }
ES_EXPORT int es_take_thrown(void) { int t = es_thrown; es_thrown = 0; return t; }
ES_EXPORT const char *es_thrown_name(void) { return es_thrown_field; }
