// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    codegen/functions.ts
 * @brief   A module of plain functions as C: the language layer's backend, with no ECS in it.
 */
import { engine, withAnyEngine, type EngineExactCoefficients } from '../engine';
import { moduleEffects } from '../effects';
import { moduleFacts } from '../facts';
import {
    EXPORT_MACRO, LIST_DECLS, LIST_EXPORTS, mathRuntime, OBJECT_DECLS, objectExports, OBJECT_LIST_DECLS,
    OBJECT_LIST_EXPORTS, ANY_LIST_DECLS, ANY_LIST_EXPORTS, tableDecls, tableExports, PRELUDE, BUF_DECLS, BUF_EXPORTS, STRING_DECLS, STRING_EXPORTS, STRING_LIST_DECLS, STRING_LIST_EXPORTS, THROWN_DECLS,
    caughtRuntime, ERROR_DECLS, ERROR_EXPORTS, THROWN_EXPORTS, THROWN_NAME_DECL, thrownNames,
} from '../runtime';
import type { AbiLayout } from '../abi';
import { KIND, START, STATE, usesState, VOID, type EirFn, type EirType, type StructDef } from '../eir';
import { jsMathImports, STATE_C, cField, refFns, cFn, cName, cType, fnSignature, isRef, paramDecl, structC, structTypedefs } from './ctypes';
import { reachableFns } from './walk';
import { moduleState } from './literals';
import { counted as holdsCounted, mayThrow, crossing, refPartsOf, refRuntimeOf, type RefParts } from './refParts';
import type { Unit } from './emitState';
import { inlineFns } from '../inlineFns';
import { splitObjects } from '../scalars';
import { HOST_PRELUDE, hostExports, hostFunctions } from './hostC';
import { FnEmitter } from './emitFn';

/** A module of plain functions as C: what `lowerModule` lowered. */
export interface CFunctionModule {
    /** `estella_lang.h`: the language runtime, and nothing of an engine's ABI. */
    readonly header: string;
    /** The functions; each export is a symbol of its own name, with C parameters and a C return. */
    readonly source: string;
    /** The exports' prototypes, for a C caller to include. */
    readonly decls: string;
    /** The exported symbols, in the order the exports were given. */
    readonly symbols: readonly string[];
    /** What the functions ask of JS, each an import of its place here (host.ts): the wrapper's to give. */
    readonly hosts: readonly EirFn[];
}

/**
 * Names an export may not take as a C symbol: a C keyword, or a name the C
 * library declares in a header the module includes.
 */
const C_RESERVED = new Set([
    'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do', 'double', 'else', 'enum', 'extern',
    'float', 'for', 'goto', 'if', 'inline', 'int', 'long', 'register', 'restrict', 'return', 'short', 'signed',
    'sizeof', 'static', 'struct', 'switch', 'typedef', 'union', 'unsigned', 'void', 'volatile', 'while',
    'abs', 'acos', 'asin', 'atan', 'atan2', 'cbrt', 'ceil', 'cos', 'cosh', 'exp', 'exp2', 'expm1', 'fabs', 'floor',
    'fma', 'fmax', 'fmin', 'fmod', 'frexp', 'hypot', 'ldexp', 'log', 'log10', 'log1p', 'log2', 'lround', 'modf',
    'nan', 'pow', 'remainder', 'round', 'sin', 'sinh', 'sqrt', 'tan', 'tanh', 'trunc', 'memcpy', 'memset',
    'strlen', 'main',
    // stdio.h, stdlib.h and string.h, which the runtime of strings, arrays and objects includes.
    'printf', 'fprintf', 'sprintf', 'snprintf', 'vprintf', 'vfprintf', 'vsprintf', 'vsnprintf', 'scanf', 'fscanf', 'sscanf',
    'puts', 'fputs', 'gets', 'fgets', 'putchar', 'putc', 'fputc', 'getchar', 'getc', 'fgetc', 'ungetc', 'fopen', 'freopen',
    'fclose', 'fflush', 'fread', 'fwrite', 'fseek', 'ftell', 'rewind', 'fgetpos', 'fsetpos', 'feof', 'ferror', 'clearerr',
    'perror', 'remove', 'rename', 'tmpfile', 'tmpnam', 'setbuf', 'setvbuf',
    'malloc', 'calloc', 'realloc', 'free', 'abort', 'exit', 'atexit', 'quick_exit', 'at_quick_exit', 'getenv', 'system',
    'atoi', 'atol', 'atoll', 'atof', 'strtod', 'strtof', 'strtold', 'strtol', 'strtoll', 'strtoul', 'strtoull', 'rand',
    'srand', 'qsort', 'bsearch', 'labs', 'llabs', 'div', 'ldiv', 'lldiv', 'mblen', 'mbtowc', 'wctomb', 'mbstowcs',
    'wcstombs', 'aligned_alloc', 'strcpy', 'strncpy', 'strcat', 'strncat', 'strcmp', 'strncmp', 'strchr', 'strrchr',
    'strstr', 'strtok', 'strspn', 'strcspn', 'strpbrk', 'strerror', 'strcoll', 'strxfrm', 'memmove', 'memcmp', 'memchr',
]);

/** The header a function module includes: the language runtime and no engine. */
export function moduleHeader(exact: EngineExactCoefficients | null = null, refs: Partial<RefParts> = {}): string {
    const parts: RefParts = {
        strings: !!refs.strings, cases: !!refs.cases, numbers: !!refs.numbers, lists: !!refs.lists, objects: !!refs.objects || !!refs.objectLists,
        objectLists: !!refs.objectLists, stringLists: !!refs.stringLists, nilStrings: !!refs.nilStrings || !!refs.stringLists, bufs: !!refs.bufs, open: !!refs.open, weak: !!refs.weak, cycles: !!refs.cycles, mixes: !!refs.mixes || !!refs.anyLists, anyLists: !!refs.anyLists, errors: !!refs.errors, collections: refs.collections ?? [], tables: refs.tables ?? [],
    };
    return `/* GENERATED by @estella/compiler — do not edit. */
/* The language runtime: what a module of plain functions needs, and no engine. */
#ifndef ESTELLA_LANG_H
#define ESTELLA_LANG_H

${PRELUDE}${EXPORT_MACRO}
${mathRuntime(exact)}${refRuntimeOf(parts)}
#endif /* ESTELLA_LANG_H */
`;
}

/** What gives the module's variables their first values, once, and what lets go of them. */
function moduleStart(def: StructDef, starts: readonly string[], cycles: boolean): string[] {
    return [
        'static int es_module_started = 0;',
        'static void es_module_start(void) {', '    if (es_module_started) return;', '    es_module_started = 1;',
        ...starts.map((n) => `    ${cFn(n)}();`), '}',
        'ES_EXPORT void es_module_end(void) {', `    ${structC(STATE)} was = ${STATE_C};`,
        `    memset(&${STATE_C}, 0, sizeof ${STATE_C});`, `    ${STATE_C}.es_hdr.rc = 1u;`, '    es_module_started = 0;', '    (void)was;',
        ...def.fields.filter(([, t]) => isRef(t)).map(([n, t]) => `    ${refFns(t).release}(was.${cField(n)});`), ...(cycles ? ['    es_collect();'] : []), '}',
    ];
}

/** A value told from others by a NaN's bits: a number that may be undefined or null (runtime/nil.h), or one of several types (any.h). */
export const nilNumber = (t: EirType): boolean => (t.k === 'f64' && !!t.nil) || t.k === 'mix';
/** `v`, a place in es_v, as a value of `t`. */
const inSlot = (t: EirType, v: string): string => (t.k === 'mix' ? `es_any_in(&${v})` : v);

/** undefined, as a field of type `t` holds it. */
const noneOf = (t: EirType): string => (t.k === 'f64' ? 'ES_NUM_UNDEF' : t.k === 'bool' ? '2' : t.k === 'string' ? 'ES_STR_UNDEF' : t.k === 'mix' ? 'ES_ANY_UNDEF' : `((${cType(t)})(uintptr_t)ES_NIL_MAX)`);

/** Whether some number of `f`'s crosses a wasm call in memory: `inMemoryName` is `f` taking `es_v`, those by parameter, and the answer in es_v[0]. */
export const crossesInMemory = (f: EirFn): boolean => nilNumber(f.ret) || f.params.some((p) => nilNumber(p.type));
export const inMemoryName = (name: string): string => `es_nil_${name}`;

/**
 * C for a module of functions: each export under its own name, as a C function
 * a caller links or loads, every function it calls beside it as a static. No
 * context block, no offsets, no handshake — the parameters are the interface.
 * `nilInMemory` adds, for a caller in JS, each function whose numbers may be nothing a second time (`crossesInMemory`).
 */
export function emitModuleC(
    lowered: ReadonlyMap<string, EirFn>,
    exports: readonly string[],
    structs: ReadonlyMap<string, StructDef> = new Map(),
    { nilInMemory = false }: { readonly nilInMemory?: boolean } = {},
): CFunctionModule {
    return withAnyEngine(() => {
        for (const name of exports) {
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || C_RESERVED.has(name)) {
                throw new Error(`codegen: '${name}' cannot be a C symbol; rename the export`);
            }
        }
        const fns = splitObjects(inlineFns(lowered), structs);
        // The module's variables take their first values together: one's may be made of another's.
        const starts = [...fns.keys()].filter((n) => n.startsWith(START));
        const stateful = usesState(reachableFns(fns, exports).map((f) => f.body));
        const reached = reachableFns(fns, stateful ? [...exports, ...starts] : exports);
        const enters = new Set(reached.filter((f) => stateful && usesState(reachableFns(fns, [f.name]).map((g) => g.body))).map((f) => f.name));
        const trig = JSON.stringify(reached.map((f) => f.body)).match(/"fn":"(sin|cos)"/);
        const exact = trig ? engine().exact.coefficients : null;
        const layout: AbiLayout = { comps: new Map(), resources: new Map() };
        const offsets = new Map<string, number>();
        // What the range analysis proves decides int64 locals and untested accesses.
        const facts = moduleFacts(fns, new Set(exports));
        // What the module holds: its functions, and the shapes held by reference, whose fields may be arrays.
        const kept = [...structs.values()].filter((d) => d.boxed);
        const held = refPartsOf(reached, kept);
        // A shape only functions left to JS hold has no runtime here to be written on.
        const boxedDefs = held.objects ? kept : [];
        const parts = { ...held, tables: crossing(exports.map((n) => fns.get(n)!), structs) };
        const { strings, lists, objectLists, stringLists } = parts;
        const counted = holdsCounted(parts);
        const throws = mayThrow(parts);
        // What each function may write or throw (effects.ts): the order of operands, the tests after calls, threads.
        const effects = moduleEffects(fns, parts.nilStrings, (name, e) => { const r = facts.get(name)?.range(e); return !r || r.undef || r.nul === true; });
        const literals = new Map<string, string>();
        const error = boxedDefs.find((d) => d.error);
        const unit: Unit = {
            layout, offsets, literals, structDefs: structs, pure: effects.pure, throwers: effects.throws, writers: effects.writes, raisers: effects.raises, undefStrings: parts.nilStrings,
            throwNames: new Map(), catches: JSON.stringify(reached.map((f) => f.body)).includes('"s":"try"'),
        };
        const hosts = reached.filter((f) => f.host);
        const bodies = reached.filter((f) => !f.host).map((f) => {
            const e = new FnEmitter(unit);
            e.fn(f, facts.get(f.name) ?? null);
            return e.text;
        });
        const exported = exports.map((name) => {
            const f = fns.get(name)!;
            const params = f.params.map(paramDecl).join(', ');
            const args = f.params.map((p) => (p.type.k === 'array' ? `${cName(p)}, ${cName(p)}_len` : cName(p)));
            const start = enters.has(name) ? 'es_module_start(); ' : '';
            // An object comes back by value: the caller's C, not this module's storage.
            if (f.ret.k === 'struct') {
                const T = structC(f.ret.name);
                return {
                    head: `ES_EXPORT ${T} ${name}(${params || 'void'})`,
                    body: `{ ${T} r; ${start} ${cFn(f.name)}(${[...args, '&r'].join(', ')}); return r; }`,
                };
            }
            // A throw is the caller's to take with es_take_thrown; what the call returns then is no value.
            const call = `${cFn(f.name)}(${args.join(', ')})`;
            return { head: `ES_EXPORT ${cType(f.ret)} ${name}(${params || 'void'})`, body: f.ret.k === 'void' ? `{ ${start}${call}; }` : `{ ${start}return ${call}; }` };
        });
        // A NaN's bits do not cross a wasm call as a number, so a number that may be nothing crosses in memory.
        if (nilInMemory) {
            for (const f of exports.map((n) => fns.get(n)!).filter(crossesInMemory)) {
                const held = (p: { readonly type: EirType }): boolean => nilNumber(p.type);
                const params = f.params.filter((p) => !held(p)).map(paramDecl);
                const args = f.params.map((p, i) => (held(p) ? inSlot(p.type, `es_v[${i}]`) : p.type.k === 'array' ? `${cName(p)}, ${cName(p)}_len` : cName(p)));
                const call = `${cFn(f.name)}(${args.join(', ')})`;
                const back = nilNumber(f.ret) ? VOID : f.ret;
                exported.push({
                    head: `ES_EXPORT ${cType(back)} ${inMemoryName(f.name)}(${['double *es_v', ...params].join(', ')})`,
                    body: `{ (void)es_v; ${enters.has(f.name) ? 'es_module_start(); ' : ''}${nilNumber(f.ret) ? f.ret.k === 'mix' ? `es_any_out(&es_v[0], ${call});` : `es_v[0] = ${call};` : back.k === 'void' ? `${call};` : `return ${call};`} }`,
                });
            }
        }
        const literal = (s: string): string => { if (!literals.has(s)) literals.set(s, `es_lit${literals.size}`); return `ES_LIT(${literals.get(s)!})`; };
        const caught = bodies.some((b) => b.includes('es_caught()')) ? caughtRuntime(literal('TypeError'), literal('RangeError'), (cls, message) => `es_new_${error!.name}(${[cls, cls, message, ...error!.fields.slice(3).map(([n, t]) => (n === KIND ? '0.0' : noneOf(t)))].join(', ')})`) : null;
        const typedefs = structTypedefs([...structs.values()].filter((d) => !d.boxed || held.objects), { ...parts, hosts: hosts.length > 0 });
        if (parts.open && (boxedDefs.length > 0xFFE || boxedDefs.some((d) => d.fields.length > 500))) throw new Error('codegen: more shapes, or a larger one, than a module with values of any type can tell apart');
        // What each shape is, by its number: a function, a tuple.
        const envs = new Set(boxedDefs.flatMap((d) => d.fn?.envs.map((e) => e.shape) ?? []));
        const kinds = parts.open ? [`const unsigned char es_shape_is[] = { 0u${boxedDefs.map((d) => `, ${envs.has(d.name) || d.fn ? 1 : d.tuple ? 2 : 0}u`).join('')} };`, ''] : [];
        // Literals are statics whose count is never touched: no data a module owns changes.
        const statics = moduleState(literals);
        const source = [
            '/* GENERATED by @estella/compiler — do not edit. */',
            '#include "estella_lang.h"',
            '',
            ...(counted ? ['#ifdef ES_REF_COUNT', 'long es_ref_live = 0;', '#endif', ...statics, ''] : []),
            ...(hosts.length > 0 ? [HOST_PRELUDE, ''] : []),
            ...jsMathImports(reached),
            ...typedefs,
            ...kinds,
            // The module's variables: an object nothing counts away.
            ...(stateful ? [`static ${structC(STATE)} ${STATE_C} = { .es_hdr = { .rc = 1u } };`, ''] : []),
            // Declared first, so one function may call another written after it.
            ...reached.map((f) => `${fnSignature(f)};`),
            ...(caught ? ['static es_any es_caught(void);'] : []),
            '',
            ...(hosts.length > 0 ? hostFunctions(hosts) : []),
            ...bodies,
            ...(stateful ? moduleStart(structs.get(STATE)!, starts, parts.cycles) : []),
            ...(parts.cycles ? ['ES_EXPORT void es_module_collect(void) { es_collect(); }'] : []),
            ...exported.map((x) => `${x.head} ${x.body}`),
            ...(strings ? ['', STRING_EXPORTS] : []),
            ...(lists ? ['', LIST_EXPORTS] : []),
            ...(throws ? ['', objectExports(boxedDefs.map((d) => (d.fields.some(([, t]) => isRef(t)) || (d.host && hosts.length > 0) ? `es_drop_${d.name}` : null))), THROWN_EXPORTS,
                thrownNames([...unit.throwNames.keys()])] : []),
            ...(caught ? [caught] : []),
            ...(hosts.length > 0 ? hostExports(error!) : []),
            ...(parts.errors ? [ERROR_EXPORTS] : []),
            // An array put in an object's field, counted by it.
            ...(throws && strings ? ['ES_EXPORT void es_obj_put_str(void *o, uint32_t k, es_str *v) { es_str **at = (es_str **)((unsigned char *)o + 16u + 8u * k); es_str *old = *at; *at = es_retain(v); es_release(old); }'] : []),
            ...(throws && lists ? ['ES_EXPORT void es_obj_put_list(void *o, uint32_t k, es_list *v) { es_list **at = (es_list **)((unsigned char *)o + 16u + 8u * k); es_list *old = *at; *at = es_list_retain(v); es_list_release(old); }'] : []),
            ...(stringLists ? ['ES_EXPORT void es_obj_put_slist(void *o, uint32_t k, es_slist *v) { es_slist **at = (es_slist **)((unsigned char *)o + 16u + 8u * k); es_slist *old = *at; *at = es_slist_retain(v); es_slist_release(old); }'] : []),
            ...(objectLists ? ['ES_EXPORT void es_obj_put_olist(void *o, uint32_t k, es_olist *v) { es_olist **at = (es_olist **)((unsigned char *)o + 16u + 8u * k); es_olist *old = *at; *at = es_olist_retain(v); es_olist_release(old); }'] : []),
            ...(parts.bufs ? ['', BUF_EXPORTS, 'ES_EXPORT void es_obj_put_buf(void *o, uint32_t k, es_buf *v) { es_buf **at = (es_buf **)((unsigned char *)o + 16u + 8u * k); es_buf *old = *at; *at = es_buf_retain(v); es_buf_release(old); }'] : []),
            ...(parts.mixes ? ['ES_EXPORT void es_any_hold(double *at) { es_any_retain(es_any_in(at)); }', 'ES_EXPORT void es_any_drop(double *at) { es_any_release(es_any_in(at)); es_any_out(at, 0); }'] : []),
            ...(parts.anyLists ? [ANY_LIST_EXPORTS] : []),
            ...parts.tables.map(tableExports),
            ...(objectLists ? ['', OBJECT_LIST_EXPORTS] : []),
            ...(stringLists ? ['', STRING_LIST_EXPORTS] : []),
            '',
        ].join('\n');
        const decls = [
            '/* GENERATED by @estella/compiler — do not edit. */',
            '#include "estella_lang.h"',
            '',
            ...typedefs,
            ...(strings ? [STRING_DECLS] : []),
            ...(lists ? [LIST_DECLS] : []),
            ...(throws ? [OBJECT_DECLS, THROWN_DECLS, THROWN_NAME_DECL] : []),
            ...(stringLists ? [STRING_LIST_DECLS] : []),
            ...(throws && strings ? ['ES_EXPORT void es_obj_put_str(void *o, uint32_t k, es_str *v);'] : []),
            ...(throws && lists ? ['ES_EXPORT void es_obj_put_list(void *o, uint32_t k, es_list *v);'] : []),
            ...(stringLists ? ['ES_EXPORT void es_obj_put_slist(void *o, uint32_t k, es_slist *v);'] : []),
            ...(objectLists ? ['ES_EXPORT void es_obj_put_olist(void *o, uint32_t k, es_olist *v);'] : []),
            ...(parts.bufs ? [BUF_DECLS, 'ES_EXPORT void es_obj_put_buf(void *o, uint32_t k, es_buf *v);'] : []),
            ...(parts.mixes ? ['/* One of several types at `at`, in 8 bytes (es_any): one more count of what it is, and one fewer. */', 'ES_EXPORT void es_any_hold(double *at);', 'ES_EXPORT void es_any_drop(double *at);'] : []),
            ...(parts.errors ? [ERROR_DECLS] : []),
            ...(parts.anyLists ? [ANY_LIST_DECLS] : []),
            ...parts.tables.map(tableDecls),
            ...(objectLists ? [OBJECT_LIST_DECLS] : []),
            ...(parts.cycles ? ['/* What only holds itself let go of now, rather than when enough objects are made. */', 'ES_EXPORT void es_module_collect(void);'] : []),
            ...(stateful ? ['/* The module\'s variables as they were before its first call, what they held let go. */', 'ES_EXPORT void es_module_end(void);'] : []),
            ...exported.map((x) => `${x.head};`),
            '',
        ].join('\n');
        return { header: moduleHeader(exact, parts), source, decls, symbols: [...exports], hosts };
    });
}
