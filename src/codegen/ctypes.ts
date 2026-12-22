// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    codegen/ctypes.ts
 * @brief   EIR names and types as C: identifiers, declarations, the runtime helpers each operation is.
 */

import { askedMath, bodiesOf, cyclicShapes, eachExpr, exprsOf, isRef, collKind, MATH_FNS, nativeElem, type ArrayElem, type BitOp, type EirFn, type EirType, type LeafEnc, type ListOp, type Local, type MathFn, type Stmt, type StructDef } from '../eir';

export { isRef };

/** A C identifier from an EIR name. The id keeps distinct locals distinct even
 *  after the inliner has minted two temporaries from the same parameter. */
export function cName(l: Local): string {
    return `${l.name.replace(/[^A-Za-z0-9_]/g, '_')}_${l.id}`;
}

export function cFn(name: string): string {
    return `es_fn_${name.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

export function cSymbol(system: string): string {
    return `es_sys_${system.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

export function offsetMacro(owner: string, path: readonly string[]): string {
    return `ES_OFF_${owner}_${path.join('_')}`.replace(/[^A-Za-z0-9_]/g, '_');
}

/** `double x` but `unsigned char *x` — the star binds to the name, not the type. */
export function decl(type: string, name: string): string {
    return type.endsWith('*') ? `${type}${name}` : `${type} ${name}`;
}

/** The integer arrays a store wraps into (runtime/math.h es_wrap_*): all but the clamped one. */
export const WRAPS: ReadonlySet<ArrayElem> = new Set<ArrayElem>(['i32', 'u32', 'i16', 'u16', 'i8', 'u8']);

/** The C element type of each typed array. */
export const ARRAY_C: Record<ArrayElem, string> = {
    f64: 'double', f32: 'float', i32: 'int32_t', u32: 'uint32_t', i16: 'int16_t', u16: 'uint16_t',
    i8: 'int8_t', u8: 'uint8_t', u8c: 'uint8_t',
};

/** A parameter's C declaration: an array is its address and its length. */
export function paramDecl(p: Local): string {
    return p.type.k === 'array'
        ? `${decl(cType(p.type), cName(p))}, uint32_t ${cName(p)}_len`
        : decl(cType(p.type), cName(p));
}

export function cType(t: EirType): string {
    switch (t.k) {
        case 'f64': return 'double';
        // The engine's id for the string: a whole number in the f64 slot.
        case 'str': return 'double';
        case 'bool': return 'int';
        case 'entity': return 'uint32_t';
        // A component or resource base: the byte address the host handed over,
        // which every field access adds a constant EHT offset to.
        case 'comp': case 'res': return 'unsigned char *';
        case 'array': return `${ARRAY_C[t.elem]} *`;
        case 'struct': case 'obj': return `${structC(t.name)} *`;
        case 'void': return 'void';
        case 'string': return 'es_str *';
        case 'list': return `${listC(t)} *`;
        case 'set': case 'map': return `${collC(t)} *`;
        case 'buf': return 'es_buf *';
        case 'mix': return 'es_any ';
        default: throw new Error(`codegen: a ${t.k} is not a C value`);
    }
}

/** How a value is held, so a coercion is a lookup rather than a case tree. A
 *  base address is in the list only to be rejected: it is never an operand. */
type Repr = 'double' | 'int' | 'uint32_t' | 'address';

function repr(t: EirType): Repr {
    return t.k === 'comp' || t.k === 'res' || t.k === 'array' || t.k === 'struct' || isRef(t)
        ? 'address' : (cType(t) as Repr);
}

/** The array operations that change the array they are given. */
export const MUTATES: ReadonlySet<ListOp> = new Set<ListOp>(['set', 'setLength', 'push', 'pop', 'fill']);

/** An array's C type: of numbers, of objects, of strings, or of anything else, boxed. */
export function listC(t: EirType & { k: 'list' }): string {
    return !nativeElem(t.elem) ? 'es_alist' : t.elem.k === 'obj' ? 'es_olist' : t.elem.k === 'string' ? 'es_slist' : 'es_list';
}

/** A Set's or a Map's C type: by its key (`n` a number, `s` a string) and a Map's value (`o` an object). */
export function collC(t: EirType): string {
    if (t.k === 'set' || t.k === 'map') return `es_${t.k}_${collKind(t)}`;
    throw new Error(`codegen: a ${t.k} is not a collection`);
}
/** What raises, lowers and lowers-if-made a counted value of type `t`. */
export function refFns(t: EirType): { retain: string; release: string; made: string } {
    if (t.k === 'obj') return { retain: `(${cType(t)})es_obj_retain`, release: 'es_obj_release', made: 'es_obj_release_made' };
    if (t.k === 'set' || t.k === 'map') { const c = collC(t); return { retain: `${c}_retain`, release: `${c}_release`, made: `${c}_release_made` }; }
    if (t.k === 'mix') return { retain: 'es_any_retain', release: 'es_any_release', made: 'es_any_release_made' };
    if (t.k === 'buf') return { retain: 'es_buf_retain', release: 'es_buf_release', made: 'es_buf_release_made' };
    return t.k === 'list'
        ? { retain: `${listC(t)}_retain`, release: `${listC(t)}_release`, made: `${listC(t)}_release_made` }
        : { retain: 'es_retain', release: 'es_release', made: 'es_release_made' };
}

/** The array operations an array of objects has under its own name. */
export function listFn(list: EirType, op: string): string {
    return `${list.k === 'list' ? listC(list) : 'es_list'}_${op}`;
}

/** The C type of an object shape; a local or parameter holds a pointer to one. */
export function structC(name: string): string {
    return `es_s_${name}`;
}

/** C's keywords, which a field may not be named in C: it gets a trailing underscore. */
const C_KEYWORDS = new Set([
    'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do', 'double', 'else', 'enum', 'extern',
    'float', 'for', 'goto', 'if', 'inline', 'int', 'long', 'register', 'restrict', 'return', 'short', 'signed',
    'sizeof', 'static', 'struct', 'switch', 'typedef', 'union', 'unsigned', 'void', 'volatile', 'while',
    '_Bool', '_Complex', '_Imaginary', '_Alignas', '_Alignof', '_Atomic', '_Generic', '_Noreturn',
    '_Static_assert', '_Thread_local', 'bool', 'true', 'false', 'NULL',
]);

/** The module's variables, a static of the module's own. */
export const STATE_C = 'es_module_state';

export function cField(name: string): string {
    const safe = name.replace(/^#/, 'priv_').replace(/[^A-Za-z0-9_]/g, '_');
    return C_KEYWORDS.has(safe) ? `${safe}_` : /^[0-9]/.test(safe) ? `at_${safe}` : safe;
}

/** Which of the shapes held by reference `name` is, from 1, as an object of it says (runtime/object.h ES_SHAPE_OF). */
export function shapeNumber(defs: Iterable<StructDef>, name: string): number {
    let n = 0;
    for (const d of defs) if (d.boxed) { n++; if (d.name === name) return n; }
    throw new Error(`codegen: no shape '${name}'`);
}

/** `typedef struct es_s_Vec { double x; ... } es_s_Vec;` for each shape, one a field holds before it. */
export function structTypedefs(defs: readonly StructDef[], { cycles: traced, open, hosts = false }: { readonly cycles: boolean; readonly open: boolean; /** Whether anything asks JS for what it holds. */ readonly hosts?: boolean }): string[] {
    const byName = new Map(defs.map((d) => [d.name, d]));
    const cyclic = cyclicShapes(byName);
    const done = new Set<string>();
    const out: string[] = [];
    const emit = (d: StructDef): void => {
        if (done.has(d.name)) return;
        done.add(d.name);
        for (const [, t] of d.fields) if (t.k === 'struct') emit(byName.get(t.name)!);
        if (d.boxed) {
            // Counted, each field eight bytes: a caller outside C finds a field by its place alone. An array
            // or object a field holds is counted by it, and let go of when it is.
            const T = structC(d.name);
            const field = (t: EirType): string => (t.k === 'bool' ? 'int64_t' : t.k === 'f64' ? 'double' : cType(t));
            const fields = d.fields.map(([n, t]) => `    ${field(t)} ${cField(n)}${isRef(t) ? ' __attribute__((aligned(8)))' : ''};`);
            const params = d.fields.map(([n, t], k) => `${t.k === 'bool' ? 'int' : field(t)} es_f${k}_${cField(n)}`);
            const refs = d.fields.filter(([, t]) => isRef(t));
            const drop = refs.length > 0 || (d.host && hosts) ? `es_drop_${d.name}` : 'NULL';
            // What may be in a cycle is traced (runtime/cycle.h), and let go of with it.
            const node = (t: EirType): boolean => traced && (t.k === 'obj' || t.k === 'set' || t.k === 'map' || (t.k === 'list' && listC(t) !== 'es_list' && listC(t) !== 'es_slist'));
            out.push(`struct ${T} {`, '    es_obj es_hdr;', ...fields, '};');
            if (d.host && hosts) out.push(`static void es_drop_${d.name}(void *es_p, int es_m) { if (es_m != 1) es_host_gone((int32_t)((${T} *)es_p)->id); }`);
            if (refs.length > 0) {
                out.push(`static void es_drop_${d.name}(void *es_p, int es_m) {`, `    ${T} *es_o = (${T} *)es_p;`, ...(traced ? [] : ['    (void)es_m;']),
                    ...refs.map(([n, t]) => {
                        const release = `${refFns(t).release}(es_o->${cField(n)});`;
                        if (!traced) return `    ${release}`;
                        if (t.k === 'mix') return `    es_any_contents(es_o->${cField(n)}, es_m);`;
                        return node(t) ? `    if (es_m == 0) ${release} else if (es_m == 1) es_seen(es_o->${cField(n)});` : `    if (es_m != 1) ${release}`;
                    }), '}');
            }
            out.push(`ES_MAKE_FN ${T} *es_new_${d.name}(${params.join(', ') || 'void'}) {`,
                `    ${T} *es_o = (${T} *)es_obj_make(sizeof(${T}), ${drop});`,
                ...(cyclic.has(d.name) ? ['    es_o->es_hdr.size |= ES_CYCLIC;'] : []),
                ...(open ? [`    es_o->es_hdr.size |= ES_SHAPED(${shapeNumber(defs, d.name)}u);`] : []),
                ...d.fields.map(([n, t], k) => `    es_o->${cField(n)} = ${isRef(t) ? `${refFns(t).retain}(es_f${k}_${cField(n)})` : `es_f${k}_${cField(n)}`};`),
                '    return es_o;', '}', '');
            return;
        }
        const fields = d.fields.map(([n, t]) => `    ${t.k === 'struct' ? structC(t.name) : cType(t)} ${cField(n)};`);
        out.push(`typedef struct ${structC(d.name)} {`, ...fields, `} ${structC(d.name)};`, '');
    };
    // Every shape held by reference named first: one may hold another, either way round.
    const named = defs.filter((d) => d.boxed).map((d) => `typedef struct ${structC(d.name)} ${structC(d.name)};`);
    defs.forEach(emit);
    return named.length > 0 ? [...named, '', ...out] : out;
}

/**
 * `text`, an int, as the test an `if` or a `while` puts its own parentheses round. An expression comes with pairs of its own, and clang warns
 * of a second round `==` (-Wparentheses-equality): it is how one says an assignment was meant. gcc does not.
 */
export function test(text: string): string {
    let inner = text;
    // `({ ... })` is a value only in its parentheses.
    while (wrapped(inner) && !inner.startsWith('({')) inner = inner.slice(1, -1);
    return inner;
}

/** Whether the first parenthesis of `text` closes at its last character. */
function wrapped(text: string): boolean {
    if (!text.startsWith('(')) return false;
    let depth = 0;
    for (let i = 0; i < text.length; i++) {
        if (text[i] === '(') depth++;
        else if (text[i] === ')' && --depth === 0) return i === text.length - 1;
    }
    return false;
}

/** Convert `text` from one EIR type's representation to another's. */
export function coerce(text: string, from: EirType, to: EirType): string {
    const a = repr(from);
    const b = repr(to);
    if (a === b) return text;
    if (a === 'address' || b === 'address') {
        throw new Error('codegen: a component base is an address, not a value to convert');
    }
    if (b === 'double') return `es_i2d(${text})`;
    if (b === 'int') return a === 'double' ? `((${text}) != 0.0)` : `((${text}) != 0u)`;
    return `((uint32_t)(${text}))`;
}

/**
 * One accessor per encoding the subset admits. The integer three are absent
 * because the frontend refuses those leaves; if one reaches here it is a
 * compiler bug, and an undefined index says so louder than a wrong load.
 */
export const LOAD: Record<LeafEnc, string> = {
    f32: 'es_f32', f64: 'es_f64', bool8: 'es_bool', u8: 'es_get_u8', u32: 'es_get_u32', i32: 'es_get_i32',
};
/** An integer leaf's store is of a whole number in its range (frontend.ts checkIntegerWrites): a cast, defined. */
export const STORE: Record<LeafEnc, string> = {
    f32: 'es_set_f32', f64: 'es_set_f64', bool8: 'es_set_bool', u8: 'es_put_u8', u32: 'es_put_u32', i32: 'es_put_i32',
};

/** The integer operators, each a helper of the math runtime (runtime/math.h). */
export const BIT_C: Record<BitOp, string> = {
    '|': 'es_or', '&': 'es_and', '^': 'es_xor', '<<': 'es_shl', '>>': 'es_sar', '>>>': 'es_shr',
};

const MATH_C: Record<keyof typeof MATH_FNS, string> = {
    abs: 'es_abs', floor: 'es_floor', ceil: 'es_ceil', round: 'es_round',
    trunc: 'es_trunc', sqrt: 'es_sqrt', sign: 'es_sign', min: 'es_min', max: 'es_max',
    sin: 'es_exact_sin', cos: 'es_exact_cos',
    imul: 'es_imul', clz32: 'es_clz32', fround: 'es_fround',
};

/** The C function that is `fn` of n numbers: one asked of JS is an import for each n (jsMathImports). */
export const mathC = (fn: MathFn, n: number): string => { const asked = askedMath(fn); return asked ? `es_js_${asked}${n}` : MATH_C[fn as keyof typeof MATH_FNS]; };

/**
 * The Math functions `fns` ask of JS, declared as the imports they are: of the module `math`, which its loader gives
 * Math itself for. An engine that knows its own (V8) calls no JS for one.
 */
export function jsMathImports(fns: readonly EirFn[]): string[] {
    const asked = new Map<string, readonly [string, number]>();
    const visit = (list: readonly Stmt[]): void => list.forEach((s) => {
        for (const e of exprsOf(s)) eachExpr(e, (x) => { if (x.e === 'call' && x.target.k === 'math') { const fn = askedMath(x.target.fn); if (fn) asked.set(`${fn}${x.args.length}`, [fn, x.args.length]); } });
        bodiesOf(s).forEach(visit);
    });
    fns.forEach((f) => visit(f.body));
    return [...asked.values()].map(([fn, n]) => `__attribute__((import_module("math"), import_name("${fn}"))) double es_js_${fn}${n}(${Array.from({ length: n }, () => 'double').join(', ') || 'void'});`);
}

/** What a local or a temporary of a counted type holds before it is given a value. */
export const nothingYet = (t: EirType): string => (t.k === 'mix' ? '0' : 'NULL');

export function zeroOf(t: EirType): string {
    if (t.k === 'mix') return '0';
    if (t.k === 'string') return 'ES_STR_EMPTY';
    if (t.k === 'list' || t.k === 'set' || t.k === 'map' || t.k === 'buf') return 'NULL';
    switch (repr(t)) {
        case 'double': return '0.0';
        case 'int': return '0';
        case 'address': return '0';
        default: return '0u';
    }
}

/** `static double es_fn_name(double a_0, int b_1)` — a module function's C head. */
export function fnSignature(f: EirFn): string {
    const params = f.params.map(paramDecl);
    // An object it returns goes into storage the caller hands over.
    if (f.ret.k === 'struct') {
        return `static void ${cFn(f.name)}(${[...params, `${structC(f.ret.name)} *es_out`].join(', ')})`;
    }
    return `static ${cType(f.ret)} ${cFn(f.name)}(${params.join(', ') || 'void'})`;
}
