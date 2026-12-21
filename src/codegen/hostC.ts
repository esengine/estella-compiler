// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    codegen/hostC.ts
 * @brief   What compiled code asks of JS (host.ts), in C: an import for each, and the function that calls it.
 *
 * @details An object JS holds goes as its number, -1 undefined and -2 null; a number and a boolean as themselves, a
 *          string as its address. A number that may be nothing, and one of several types, goes in memory, in
 *          `es_host_v` at its argument's place, and comes back in the first: a NaN's bits need not live through a call.
 *          What JS throws is thrown here before the import returns (es_host_error, es_any_throw).
 */
import { HOST_ERROR, HOST_SHAPE, isHostType } from '../host';
import { KIND, withNil, type EirFn, type EirType, type StructDef } from '../eir';
import { cName, cType, fnSignature, structC } from './ctypes';

/** The most arguments something asked of JS has. */
export const HOST_ARGS = 16;
/** Whether a value of `t` goes in memory. */
export const inHostMemory = (t: EirType): boolean => t.k === 'mix' || (t.k === 'f64' && !!t.nil);

const isHost = (t: EirType): boolean => isHostType(withNil(t, 0));
const passed = (t: EirType): string => (isHost(t) ? 'int32_t' : t.k === 'f64' ? 'double' : t.k === 'bool' ? 'int' : cType(t).trim());
const answered = (t: EirType): string => (t.k === 'void' || inHostMemory(t) ? 'void' : isHost(t) ? `${structC(HOST_SHAPE)} *` : t.k === 'f64' ? 'double' : t.k === 'bool' ? 'int' : cType(t).trim());

/** Before the shapes: what one that stands for an object of JS's does as it is let go of. */
export const HOST_PRELUDE = `#ifdef __wasm__
#define ES_HOST_IMPORT(name) __attribute__((import_module("estella_host"), import_name(name)))
#else
#define ES_HOST_IMPORT(name)
#endif
ES_HOST_IMPORT("gone") void es_host_gone(int32_t id);
static double es_host_v[${HOST_ARGS}];`;

/** What each function of `hosts` is, with its import, `h0`, `h1`, ... in turn. */
export function hostFunctions(hosts: readonly EirFn[]): string[] {
    return [
        `static ES_MAYBE_UNUSED int32_t es_host_id(${structC(HOST_SHAPE)} *o) { return (void *)o == (void *)ES_UNDEF ? -1 : !ES_HELD(o) ? -2 : (int32_t)o->id; }`,
        ...hosts.flatMap((f, k) => {
            const direct = f.params.filter((p) => !inHostMemory(p.type));
            const put = f.params.flatMap((p, i) => (!inHostMemory(p.type) ? [] : [p.type.k === 'mix' ? `es_any_out(&es_host_v[${i}], ${cName(p)});` : `es_host_v[${i}] = ${cName(p)};`]));
            const call = `es_host_h${k}(${direct.map((p) => (isHost(p.type) ? `es_host_id(${cName(p)})` : cName(p))).join(', ')})`;
            const back = f.ret.k === 'void' ? `${call};` : f.ret.k === 'mix' ? `${call}; return es_any_in(&es_host_v[0]);` : inHostMemory(f.ret) ? `${call}; return es_host_v[0];` : `return ${call};`;
            return [`ES_HOST_IMPORT("h${k}") ${answered(f.ret)} es_host_h${k}(${direct.map((p) => passed(p.type)).join(', ') || 'void'});`, `${fnSignature(f)} { ${[...put, back].join(' ')} }`];
        }),
    ];
}

/** What the wrapper calls back: where the memory is, one more hold of what stands for an object, and what was thrown. */
export function hostExports(error: StructDef): string[] {
    const rest = error.fields.slice(3).map(([n, t]) => (n === HOST_ERROR ? 'host' : n === KIND ? '0.0' : t.k === 'f64' ? 'ES_NUM_UNDEF' : t.k === 'bool' ? '2' : t.k === 'string' ? 'ES_STR_UNDEF' : t.k === 'mix' ? 'ES_ANY_UNDEF' : `((${cType(t)})(uintptr_t)ES_NIL_MAX)`));
    return [
        'ES_EXPORT double *es_host_slots(void) { return es_host_v; }',
        `ES_EXPORT void *es_host_error(es_str *cls, es_str *name, es_str *message, ${structC(HOST_SHAPE)} *host) { return es_new_${error.name}(${['cls', 'name', 'message', ...rest].join(', ')}); }`,
        'ES_EXPORT void es_host_throw(void *error) { es_throw_any(es_any_ref(ES_ANY_T_OBJ, error)); }',
        'ES_EXPORT void es_host_throw_any(double *at) { es_throw_any(es_any_in(at)); }',
    ];
}
