// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    runtime.ts
 * @brief   The language runtime's C, as it is written into what the compiler emits.
 *
 * @details The C itself lives in runtime/*.h, a file per part, embedded by tools/embed-runtime.mjs (a bundled
 *          compiler cannot read files beside itself). This is where the parts are put together: what a part
 *          takes from the compiler (an engine's trigonometry coefficients) is defined before it as macros, and
 *          the template for arrays of counted elements is written in once per kind of element.
 *
 *          The prototypes a caller includes (the *_DECLS) are here as text, plainly readable in the header a
 *          caller reads; the definitions are in the runtime files.
 */
import type { EngineExactCoefficients } from './engine';
import { RUNTIME } from './runtime.generated';

/**
 * A double literal C parses back to the same bits. Two traps: an integer-valued
 * constant printed bare makes `(5 / 3)` INTEGER division in C, and `-0`
 * stringifies as "0" in JS while being a different bit pattern in the image.
 */
export function num(v: number): string {
    if (Number.isNaN(v)) return '((double)NAN)';
    if (!Number.isFinite(v)) return v > 0 ? '((double)INFINITY)' : '(-(double)INFINITY)';
    if (Object.is(v, -0)) return '(-0.0)';
    // toString gives the shortest decimal that round-trips, and strtod is
    // correctly rounded, so the bits survive the trip through the source file.
    const s = v.toString();
    return /[.eE]/.test(s) ? s : `${s}.0`;
}

/** A hole's bits, high and low words: what the wrapper writes for one and reads back (list.h ES_HOLE_HI, ES_HOLE_LO). */
export const HOLE_HI = 0x7ff80000;
export const HOLE_LO = 0x00000bad;

/** The includes and the floating-point pragma every emitted header opens with. */
export const PRELUDE = RUNTIME['prelude.h'];
/** ES_EXPORT: what makes a symbol loadable by name on every platform. */
export const EXPORT_MACRO = RUNTIME['export.h'];

/** Where math.h takes the exact trigonometry, when there is one. */
const TRIG_AT = '/* ES_EXACT_TRIG: the exact trigonometry (trig.h) goes here, where an engine supplies its coefficients. */\n';

/** The Math operations ECMAScript specifies exactly, and the exact trigonometry with an engine's coefficients. */
export function mathRuntime(exact: EngineExactCoefficients | null): string {
    const math = RUNTIME['math.h'];
    if (!math.includes(TRIG_AT)) throw new Error('runtime: math.h has lost its place for the trigonometry');
    if (!exact) return math.replace(TRIG_AT, '') + RUNTIME['nil.h'];
    const coefficients = [
        ['ES_PIO2_HI', exact.PIO2_HI], ['ES_PIO2_LO', exact.PIO2_LO], ['ES_TWO_OVER_PI', exact.TWO_OVER_PI],
        ...[exact.S1, exact.S2, exact.S3, exact.S4, exact.S5, exact.S6].map((v, i) => [`ES_EXACT_S${i + 1}`, v] as const),
        ...[exact.C1, exact.C2, exact.C3, exact.C4, exact.C5, exact.C6].map((v, i) => [`ES_EXACT_C${i + 1}`, v] as const),
    ] as const;
    const defines = coefficients.map(([name, v]) => `#define ${name} ${num(v)}\n`).join('');
    return math.replace(TRIG_AT, `${defines}${RUNTIME['trig.h']}`) + RUNTIME['nil.h'];
}

/** What strings, arrays and objects share: where memory comes from, a string's head, the module's state, index rules. */
/** Where a module's memory comes from (alloc.h): counted values and a system's growing records both allocate so. */
export const allocRuntime = (): string => RUNTIME['alloc.h'];
export const refRuntime = (): string => RUNTIME['ref.h'];
/** A system's records in a buffer that grows (records.h), after alloc.h. */
export const recordsRuntime = (): string => RUNTIME['records.h'];
export const stringRuntime = (): string => RUNTIME['numtext.h'] + RUNTIME['string.h'];
/** toUpperCase and toLowerCase, after string.h; the tables only for C with no JS beside it. */
export const caseRuntime = (): string => `#if !defined(ES_ENGINE_HEAP) && !defined(ES_JS_CASE)\n${RUNTIME['case_tables.h']}#endif\n${RUNTIME['case.h']}`;
/** Number(s), parseInt, toFixed and their like, after string.h. */
export const strnumRuntime = (): string => RUNTIME['strnum.h'];
export const listRuntime = (): string => RUNTIME['list.h'];
export const objectRuntime = (): string => RUNTIME['object.h'];

/** One kind of counted element an array may hold: the macros reflist.h and reflist_exports.h are written in with. */
interface CountedKind {
    readonly list: string;
    readonly elem: string;
    readonly retain: string;
    readonly release: string;
    readonly undef: string;
    readonly eq: string;
    readonly same?: string;
    readonly none: string;
    readonly is: string;
    readonly visit: string;
    /** Among what may be in a cycle (cycle.h): 0 is an object, -1 none of them. */
    readonly kind: number;
}

const OBJECTS: CountedKind = {
    list: 'es_olist', elem: 'es_obj *', retain: '((es_obj *)es_obj_retain(x))', release: 'es_obj_release(x)',
    undef: 'ES_UNDEF', eq: '((a) == (b))', kind: 1, none: 'NULL', is: '((x) != NULL)',
    visit: 'do { if ((m) == 1) es_seen(x); else if ((m) == 0) es_obj_release(x); } while (0)',
};
const STRINGS: CountedKind = {
    list: 'es_slist', elem: 'es_str *', retain: 'es_retain(x)', release: 'es_release(x)',
    undef: 'ES_STR_UNDEF', eq: 'es_str_eq((a), (b))', kind: -1, none: 'NULL', is: '((x) != NULL)', visit: 'do { if ((m) != 1) es_release(x); } while (0)',
};
/** Of any type: what no other array holds, boxed (eir.ts nativeElem). */
const ANY: CountedKind = {
    list: 'es_alist', elem: 'es_any', retain: 'es_any_retain(x)', release: 'es_any_release(x)',
    undef: 'ES_ANY_UNDEF', eq: 'es_any_eq((a), (b))', same: 'es_any_same((a), (b))', kind: 3, none: 'ES_ANY_HOLE', is: '((x) != ES_ANY_HOLE)', visit: 'es_any_contents((x), (m))',
};

/** `file`, a template of reflist's, written in for `k`: its macros defined before it, as it undefines them after. */
function writtenFor(k: CountedKind, file: 'reflist.h' | 'reflist_exports.h'): string {
    return [
        `#define ES_RL ${k.list}`,
        `#define ES_RL_ELEM ${k.elem}`,
        `#define ES_RL_RETAIN(x) ${k.retain}`,
        `#define ES_RL_RELEASE(x) ${k.release}`,
        `#define ES_RL_NONE ${k.none}`,
        `#define ES_RL_IS(x) ${k.is}`,
        ...(file === 'reflist.h' ? [`#define ES_RL_UNDEF ${k.undef}`, `#define ES_RL_EQ(a, b) ${k.eq}`, `#define ES_RL_SAME(a, b) ${k.same ?? k.eq}`, `#define ES_RL_VISIT(x, m) ${k.visit}`, `#define ES_RL_KIND ${k.kind}`] : []),
        RUNTIME[file],
    ].join('\n');
}

/** Arrays of objects held by reference, and of strings: reflist.h for each. */
export const objectListRuntime = (): string => writtenFor(OBJECTS, 'reflist.h');
export const stringListRuntime = (): string => writtenFor(STRINGS, 'reflist.h');
export const anyListRuntime = (): string => writtenFor(ANY, 'reflist.h');
/** What a Set or a Map starts with, before anything that may let go of one. */
export const collRuntime = (): string => RUNTIME['coll.h'];

/**
 * A Set's or a Map's key, `n` a number, `s` a string, `o` an object, `w` one it does not hold (a WeakMap's) or `m` any other, and a Map's value: `o` an object held by reference, `b` a
 * boolean, `l`, `L` and `S` an array of numbers, objects and strings, `B` a typed array, `m` one of several types.
 */
export type CollKey = 'n' | 's' | 'o' | 'm' | 'w';
export type CollVal = 'n' | 's' | 'o' | 'b' | 'l' | 'L' | 'S' | 'B' | 'm';

const KEYS: Readonly<Record<CollKey, readonly string[]>> = {
    n: ['double', 'es_key_num_hash(k)', 'es_key_num_eq((a), (b))', 'es_key_num(k)', '(k)', '((void)(k))'],
    s: ['es_str *', 'es_str_hash(k)', 'es_str_eq((a), (b))', '(k)', 'es_retain(k)', 'es_release(k)'],
    o: ['es_obj *', 'es_key_ptr_hash(k)', '((a) == (b))', '(k)', '((es_obj *)es_obj_retain(k))', 'es_obj_release(k)'],
    w: ['es_obj *', 'es_key_ptr_hash(k)', '((a) == (b))', '(k)', 'es_weak_key(k)', '((void)(k))'],
    m: ['es_any', 'es_key_any_hash(k)', 'es_any_same((a), (b))', 'es_key_any(k)', 'es_any_retain(k)', 'es_any_release(k)'],
};
const VALUES: Readonly<Record<CollVal, readonly string[]>> = {
    n: ['double', '(v)', '((void)(v))', 'ES_NUM_UNDEF'],
    s: ['es_str *', 'es_retain(v)', 'es_release(v)', 'ES_STR_UNDEF'],
    o: ['es_obj *', '((es_obj *)es_obj_retain(v))', 'es_obj_release(v)', 'ES_UNDEF'],
    b: ['int', '(v)', '((void)(v))', '2'],
    l: ['es_list *', 'es_list_retain(v)', 'es_list_release(v)', '((es_list *)(uintptr_t)ES_NIL_MAX)'],
    L: ['es_olist *', 'es_olist_retain(v)', 'es_olist_release(v)', '((es_olist *)(uintptr_t)ES_NIL_MAX)'],
    S: ['es_slist *', 'es_slist_retain(v)', 'es_slist_release(v)', '((es_slist *)(uintptr_t)ES_NIL_MAX)'],
    B: ['es_buf *', 'es_buf_retain(v)', 'es_buf_release(v)', '((es_buf *)(uintptr_t)ES_NIL_MAX)'],
    m: ['es_any', 'es_any_retain(v)', 'es_any_release(v)', 'ES_ANY_UNDEF'],
};

/** The number keys' helpers, once before every collection. */
export const collectionKeysRuntime = (any: boolean): string => RUNTIME['collection_keys.h'] + (any ? RUNTIME['any_keys.h'] : '');


/** What finds the cycles of a module whose types allow one, before anything that may be in one. */
export const cycleRuntime = (): string => `#define ES_CYCLES 1\n${RUNTIME['cycle.h']}`;

/** What each kind of value in one holds, after them all: `lists` arrays of objects, `any` arrays of any type, `colls` Sets and Maps. */
export function cycleKinds(lists: boolean, any: boolean, colls: boolean): string {
    const cases = [...(lists ? ['case 1: es_olist_contents((es_olist *)n, mode); break;'] : []),
        ...(colls ? ['case 2: ((es_coll *)n)->own(n, mode); break;'] : []),
        ...(any ? ['case 3: es_alist_contents((es_alist *)n, mode); break;'] : [])];
    return `#define ES_NODE_KINDS ${cases.join(' ')}\n${RUNTIME['cycle_kinds.h']}`;
}

/** A key or a value of `kind` as es_node_contents asks of it (cycle.h); in a module with no cycles, let go of. */
const visited = (kind: string, x: string, release: string): string => (kind === 'w' ? `((void)(${x}), (void)(mode))` : kind === 'm' ? `es_any_contents((${x}), (mode))`
    : kind === 'o' || kind === 'L' ? `do { if ((mode) == 1) es_seen(${x}); else if ((mode) == 0) { ${release}; } } while (0)` : `do { if ((mode) != 1) { ${release}; } } while (0)`);

/** collection.h written in for a Set of `key` (value null) or a Map of `key` to `value`: es_set_n, es_map_so, ... */
export function collectionRuntime(key: CollKey, value: CollVal | null): string {
    const [K, hash, eq, norm, retain, release] = KEYS[key];
    return [
        ...(key === 'w' ? ['#define ES_CL_WEAK 1'] : []),
        `#define ES_CL ${value === null ? `es_set_${key}` : `es_map_${key}${value}`}`,
        `#define ES_CL_KEY ${K}`,
        `#define ES_CL_KEY_HASH(k) ${hash}`,
        `#define ES_CL_KEY_EQ(a, b) ${eq}`,
        `#define ES_CL_KEY_NORM(k) ${norm}`,
        `#define ES_CL_KEY_RETAIN(k) ${retain}`,
        `#define ES_CL_KEY_RELEASE(k) ${release}`,
        `#define ES_CL_HAS_VALUE ${value === null ? 0 : 1}`,
        `#define ES_CL_KEY_VISIT(k, mode) ${visited(key, 'k', release!)}`,
        `#define ES_CL_KEY_PLACE(k) ${key === 'n' ? 'es_key_num_place(k)' : key === 's' ? 'es_key_str_place(k)' : key === 'm' ? 'es_key_any_place(k)' : '((void)(k), -1.0)'}`,
        ...(value === null ? [] : (() => {
            const [V, vretain, vrelease, undef] = VALUES[value];
            return [`#define ES_CL_VAL ${V}`, `#define ES_CL_VAL_RETAIN(v) ${vretain}`, `#define ES_CL_VAL_RELEASE(v) ${vrelease}`, `#define ES_CL_VAL_UNDEF ${undef}`,
                `#define ES_CL_VAL_VISIT(v, mode) ${visited(value, 'v', vrelease!)}`];
        })()),
        RUNTIME['collection.h'],
    ].join('\n');
}

/** A kind of Set, Map or table (`sn`: eir.ts collKind) for a caller, and what it is declared as. */
const collName = (kind: string): string => `es_${kind.length === 1 ? 'set' : 'map'}_${kind}`;
export const tableExports = (kind: string): string => [`#define ES_TB ${collName(kind)}`, `#define ES_TB_KEY ${KEYS[kind[0] as CollKey][0]}`, `#define ES_TB_HAS_VALUE ${kind.length === 1 ? 0 : 1}`,
    `#define ES_TB_VAL ${kind.length === 1 ? 'int' : VALUES[kind[1] as CollVal][0]}`, RUNTIME['table_exports.h']].join('\n');
export const tableDecls = (kind: string): string => {
    const T = collName(kind);
    return `ES_EXPORT ${T} *${T}_make(void);
ES_EXPORT void ${T}_put(${T} *c, const void *at);
ES_EXPORT int ${T}_read(${T} *c, uint32_t i, void *at);
ES_EXPORT void ${T}_give(void *o, uint32_t k, ${T} *v);
ES_EXPORT void ${T}_drop(${T} *c);`;
};

/** Values of one of several types, `has` the kinds held by reference the module has. */
export const anyRuntime = (has: readonly string[]): string => `${has.map((k) => `#define ES_ANY_HAS_${k} 1\n`).join('')}${RUNTIME['any.h']}`;

/** Values the program throws, after any.h and the objects one of them may be. */
export const errorRuntime = (): string => RUNTIME['error.h'];
/** What a `catch` is given, `made` the C that makes an Error of its class, name and message. */
export const caughtRuntime = (type: string, range: string, made: (cls: string, message: string) => string): string => `static es_any es_caught(void) {
    int k = es_thrown;
    es_thrown = 0;
    if (k == 7) { es_any v = es_thrown_any; es_thrown_any = ES_ANY_UNDEF; return v; }
    { es_str *m = es_fault_text(k, es_throw_names[es_thrown_field]); es_any v = es_any_ref(ES_ANY_T_OBJ, ${made(`(k > 4 ? ${range} : ${type})`, 'm')}); es_release(m); return v; }
}`;
/** For a caller: what was thrown where es_take_thrown says 7, its count the caller's. */
export const ERROR_EXPORTS = 'ES_EXPORT void es_thrown_take(double *at) { es_any_out(at, es_thrown_any); es_thrown_any = ES_ANY_UNDEF; }';
export const ERROR_DECLS = 'ES_EXPORT void es_thrown_take(double *at);';

/** Typed arrays held by reference, and what fills one from an array of numbers where the module has those. */
export const bufRuntime = (lists: boolean): string => RUNTIME['buf.h'] + (lists ? RUNTIME['buf_list.h'] : '');
export const BUF_EXPORTS = RUNTIME['buf_exports.h'];
export const BUF_DECLS = `ES_EXPORT es_buf *es_buf_make(uint32_t k, uint32_t n);
ES_EXPORT void *es_buf_data(es_buf *b);
ES_EXPORT uint32_t es_buf_length(es_buf *b);
ES_EXPORT es_buf *es_buf_owner(es_buf *b);
ES_EXPORT void es_buf_drop(es_buf *b);`;

export const STRING_EXPORTS = RUNTIME['string_exports.h'];
export const LIST_EXPORTS = RUNTIME['list_exports.h'];
export const OBJECT_LIST_EXPORTS = writtenFor(OBJECTS, 'reflist_exports.h');
export const STRING_LIST_EXPORTS = writtenFor(STRINGS, 'reflist_exports.h');

/**
 * The exported half of objects: `drops` is what lets go of each shape's fields, by its place among the shapes
 * held by reference (es_obj_new's kind), null for one holding only numbers.
 */
export function objectExports(drops: readonly (string | null)[]): string {
    return `static void (*const es_obj_drops[])(void *, int) = { ${drops.map((d) => d ?? 'NULL').join(', ') || 'NULL'} };\n${RUNTIME['object_exports.h']}`;
}

export const STRING_DECLS = `ES_EXPORT es_str *es_str_make(uint32_t len);
ES_EXPORT es_str *es_str_undefined(void);
ES_EXPORT es_str *es_str_null(void);
ES_EXPORT uint16_t *es_str_data(es_str *s);
ES_EXPORT void es_str_widen(es_str *s);
ES_EXPORT uint32_t es_str_length(es_str *s);
ES_EXPORT void es_str_drop(es_str *s);`;

export const LIST_DECLS = `ES_EXPORT es_list *es_list_alloc(uint32_t n);
ES_EXPORT double *es_list_data(es_list *l);
ES_EXPORT uint32_t es_list_size(es_list *l);
ES_EXPORT uint32_t es_list_props(es_list *l);
ES_EXPORT double es_list_prop_key(es_list *l, uint32_t j);
ES_EXPORT double es_list_prop_value(es_list *l, uint32_t j);
ES_EXPORT void es_list_drop(es_list *l);`;

export const OBJECT_DECLS = `ES_EXPORT void *es_obj_new(uint32_t n, uint32_t kind);
ES_EXPORT void es_obj_put_obj(void *o, uint32_t k, void *v);
ES_EXPORT void *es_undefined(void);
ES_EXPORT void es_obj_drop(void *o);`;

/** What a caller outside C takes a throw with (thrown_exports.h), and its prototypes. */
export const THROWN_EXPORTS = RUNTIME['thrown_exports.h'];
export const THROWN_DECLS = `ES_EXPORT int es_take_thrown(void);
ES_EXPORT uint32_t es_thrown_field_id(void);`;

/** A module of functions' table of thrown names, and what reads the last throw's name out of it: a C caller's
 *  convenience, as such a module may hold data (one of systems may not, and names them in its manifest). */
export function thrownNames(names: readonly string[]): string {
    return `static const char *const es_throw_names[] = { ${names.map((n) => JSON.stringify(n)).join(', ') || '""'} };
ES_EXPORT const char *es_thrown_name(void) { return es_throw_names[es_thrown_field]; }`;
}
export const THROWN_NAME_DECL = 'ES_EXPORT const char *es_thrown_name(void);';

/** The prototypes of an array of counted elements' exports, for a caller to include. */
function countedDecls(L: string, E: string): string {
    return `ES_EXPORT ${L} *${L}_alloc(uint32_t n);
ES_EXPORT void ${L}_put(${L} *l, uint32_t i, ${E} *v);
ES_EXPORT ${E} **${L}_data(${L} *l);
ES_EXPORT uint32_t ${L}_size(${L} *l);
ES_EXPORT uint32_t ${L}_props(${L} *l);
ES_EXPORT double ${L}_prop_key(${L} *l, uint32_t j);
ES_EXPORT ${E} *${L}_prop_value(${L} *l, uint32_t j);
ES_EXPORT void ${L}_drop(${L} *l);`;
}

export const OBJECT_LIST_DECLS = countedDecls(OBJECTS.list, 'es_obj');
/** Arrays of any type, for a caller who reads and writes their elements in memory (runtime/any.h). */
export const ANY_LIST_EXPORTS = `${writtenFor(ANY, 'reflist_exports.h')}
ES_EXPORT es_any *es_alist_prop_at(es_alist *l, uint32_t j) { return &l->props[j].value; }
ES_EXPORT void es_obj_put_alist(void *o, uint32_t k, es_alist *v) { es_alist **at = (es_alist **)((unsigned char *)o + 16u + 8u * k); es_alist *old = *at; *at = es_alist_retain(v); es_alist_release(old); }`;
export const ANY_LIST_DECLS = `ES_EXPORT es_alist *es_alist_alloc(uint32_t n);
ES_EXPORT es_any *es_alist_data(es_alist *l);
ES_EXPORT uint32_t es_alist_size(es_alist *l);
ES_EXPORT uint32_t es_alist_props(es_alist *l);
ES_EXPORT double es_alist_prop_key(es_alist *l, uint32_t j);
ES_EXPORT es_any *es_alist_prop_at(es_alist *l, uint32_t j);
ES_EXPORT void es_alist_drop(es_alist *l);
ES_EXPORT void es_obj_put_alist(void *o, uint32_t k, es_alist *v);`;
export const STRING_LIST_DECLS = countedDecls(STRINGS.list, 'es_str');
