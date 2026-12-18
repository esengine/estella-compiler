/* SPDX-License-Identifier: Apache-2.0
   SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
   runtime/records.h: The records a system appends for its host (commands, events), in a buffer that grows.
   Written into the C the compiler emits as it is, but for this comment (src/runtime.generated.ts, by
   tools/embed-runtime.mjs). */

/* Where `n` more records of `unit` bytes go in the buffer *buf, holding `count` of *cap: the buffer as it is while
   it has room, else one twice as large of the module's own, the records copied over. A buffer the module made before
   (*grown) is let go of; the host's first stays the host's. The system writes the buffer and capacity back to its
   header, and the host lets a buffer the module made go with es_records_free once it has read it.
   A host addressing one block by offset (ES_ADDR_BASE) has no address for memory of the module's: there the answer
   is NULL once full, the record is not written, and the count still rises past the capacity, which the host sees. */
static inline void *es_records_at(void **buf, uint32_t *cap, uint32_t count, uint32_t n, size_t unit, int *grown) {
    if (count + n > *cap) {
#if defined(ES_ADDR_BASE)
        (void)grown;
        return NULL;
#else
        uint32_t next = *cap > 0u ? *cap : 64u;
        unsigned char *more;
        while (next < count + n) next *= 2u;
        next *= 2u;
        more = (unsigned char *)es_alloc((size_t)next * unit);
        if (count > 0u) memcpy(more, *buf, (size_t)count * unit);
        if (*grown) ES_FREE(*buf);
        *grown = 1;
        *buf = more;
        *cap = next;
#endif
    }
    return (unsigned char *)*buf + (size_t)count * unit;
}

/* A record buffer a system made, let go of by its host after reading it: the module's allocator, not the host's. */
ES_EXPORT void es_records_free(es_addr_t buf) { ES_FREE((void *)ES_PTR(buf)); }
