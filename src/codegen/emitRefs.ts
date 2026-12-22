// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    codegen/emitRefs.ts
 * @brief   Strings, arrays and objects: each borrowed for the statement, or owned by what receives it.
 */
import { bodiesOf, collKind, exprsOf, nativeElem, partsOf, type EirFn, type EirType, mixKind, withNil, BOOL, F64, STR_RECEIVER_OPS, type MixKind, type ArrayElem, type Expr, type Local, type Stmt, type StrOp } from '../eir';
import { STATE_C, cField, cName, collC, coerce, cType, decl, isRef, listFn, refFns, shapeNumber } from './ctypes';
import { seq } from './emitState';
import { PlaceEmitter } from './emitPlaces';

/** What the runtime calls each kind of value among several (any.h). */
const MIX_TAG: Readonly<Record<MixKind, string>> = {
    num: 'ES_ANY_T_NUM', bool: 'ES_ANY_T_BOOL', str: 'ES_ANY_T_STR', list: 'ES_ANY_T_LIST', olist: 'ES_ANY_T_OLIST', slist: 'ES_ANY_T_SLIST', alist: 'ES_ANY_T_ALIST', obj: 'ES_ANY_T_OBJ', buf: 'ES_ANY_T_BUF',
    fn: 'ES_ANY_T_OBJ', tuple: 'ES_ANY_T_OBJ', ref: 'ES_ANY_T_OBJ',
};

/** Each element type's number in the runtime (buf.h). */
const BUF_KIND: Readonly<Record<ArrayElem, number>> = { f64: 0, f32: 1, i32: 2, u32: 3, i16: 4, u16: 5, i8: 6, u8: 7, u8c: 8 };

/** Element `k` of array `xs` read: by the index itself where it is a whole number made a double to be one (`intToDouble`). */
function elementRead(L: (op: string) => string, op: 'get' | 'at', xs: string, k: string, nil = ''): string {
    if (op === 'at') return `${L('at')}(${xs}, ${k})`;
    const whole = /^(?:es_i2d\(|\(\(double\))(.*)\)$/s.exec(k)?.[1];
    let depth = 0;
    // The one call around it all, and not the first of two.
    const one = whole !== undefined && [...whole].every((c) => (c === '(' ? ++depth : c === ')' ? --depth : 0) >= 0);
    return `${L(one ? `geti${nil}` : `get${nil}`)}(${xs}, ${one ? whole : k})`;
}

/** The string operations that give a part of their string, which a span shows where it is. */
const CUTS: ReadonlySet<StrOp> = new Set<StrOp>(['at', 'charAt', 'slice', 'substring']);
/** The ones that look for their second argument in their first. */
const SEEKS: ReadonlySet<StrOp> = new Set<StrOp>(['indexOf', 'lastIndexOf', 'includes', 'startsWith', 'endsWith']);

export abstract class RefEmitter extends PlaceEmitter {
    /** What a write gives local `l` (emitLoops.ts). */
    protected abstract localValue(l: Local, value: Expr): string;

    /**
     * `e`, a string, array or object, as it is held where it is read: an element of an array, a field of an object,
     * with no count of its own. Only for an operation that lets go of nothing before it counts what it keeps, with
     * nothing evaluated between the read and it that could let go of the array or object holding `e` (`ordered`).
     */
    protected borrowed(e: Expr): string {
        if (e.e === 'as') return this.borrowed(e.v);
        if (e.e === 'needs') return this.needed(e, this.borrowed(e.v));
        if (e.e === 'cast') return `((${cType(e.type)})${this.borrowed(e.v)})`;
        if (e.e === 'pick') return this.picked(e, this.borrowed(e.v));
        if (e.e === 'mix') return this.mixed(e, isRef(e.v.type) ? this.borrowed(e.v) : this.expr(e.v));
        if (e.e === 'lop' && (e.op === 'get' || e.op === 'at')) return `((${cType(e.type)})${this.listValue(e)})`;
        if (e.e === 'oop' && e.op === 'get') return this.objValue(e);
        if (e.e === 'cop' && (e.op === 'get' || e.op === 'keyAt' || e.op === 'valueAt')) return `((${cType(e.type)})${this.collValue(e)})`;
        return this.strBorrow(e);
    }

    /** `e`, a string or an array, borrowed until the end of the current statement. */
    protected strBorrow(e: Expr): string {
        switch (e.e) {
            case 'text': return this.lit(e.value);
            case 'nil': return this.nothing(e);
            case 'as': return this.strBorrow(e.v);
            case 'cast': return `((${cType(e.type)})${this.strBorrow(e.v)})`;
            case 'pick': return this.picked(e, this.strBorrow(e.v));
            case 'mix': return this.mixed(e, this.expr(e.v));
            case 'absent': return this.nothing({ e: 'nil', which: 1, type: e.type });
            case 'state': return `(&${STATE_C})`;
            case 'needs': return this.needed(e, this.strBorrow(e.v));
            case 'bind': return this.bound(e, () => this.strBorrow(e.body));
            case 'seq': return `((void)${this.expr(e.first)}, ${this.strBorrow(e.body)})`;
            case 'read':
                if (e.place.p === 'local' && this.spanLocals.has(e.place.id)) return this.tempOwned(this.strOwned(e), e.type);
                return this.read(e.place, e.type);
            case 'select':
                return `(${coerce(this.expr(e.cond), e.cond.type, BOOL)} ? ${this.strBorrow(e.then)} : ${this.strBorrow(e.otherwise)})`;
            default: return this.tempOwned(this.strOwned(e), e.type);
        }
    }

    /** `e`, a string or an array, as the receiver owns it: one count of its own to release. */
    protected strOwned(e: Expr): string {
        switch (e.e) {
            case 'text': return this.lit(e.value);
            // Nothing is counted by no one.
            case 'nil': return this.nothing(e);
            case 'as': return this.strOwned(e.v);
            case 'cast': return `((${cType(e.type)})${this.strOwned(e.v)})`;
            case 'pick': return `${refFns(e.type).retain}(${this.strBorrow(e)})`;
            case 'mix': return isRef(e.v.type) ? this.mixed(e, this.strOwned(e.v)) : this.mixed(e, this.expr(e.v));
            case 'absent': return this.nothing({ e: 'nil', which: 1, type: e.type });
            case 'mop': return this.mixText(e);
            case 'state': return `${refFns(e.type).retain}(&${STATE_C})`;
            case 'needs': return `${refFns(e.type).retain}(${this.strBorrow(e)})`;
            case 'bind': return this.bound(e, () => this.strOwned(e.body));
            case 'seq': return `((void)${this.expr(e.first)}, ${this.strOwned(e.body)})`;
            case 'read':
                if (e.place.p === 'local' && this.spanLocals.has(e.place.id)) return `es_span_str(${cName(this.local(e.place.id))})`;
                return `${refFns(e.type).retain}(${this.strBorrow(e)})`;
            case 'select': return `${refFns(e.type).retain}(${this.strBorrow(e)})`;
            case 'lop': return this.listOwned(e);
            case 'cop': return this.collOwned(e);
            case 'bop': return this.bufOwned(e);
            case 'object': return this.objectMade(e);
            // An array or object a field holds, counted once more for the receiver.
            case 'oop': return `${refFns(e.type).retain}(${this.objValue(e)})`;
            case 'call':
                if (e.target.k !== 'fn') break;
                return this.callOf(e);
            case 'strop': {
                if (e.op === 'concat' || e.op === 'plus') return this.joined(e);
                const n = e.args.length;
                if (CUTS.has(e.op)) {
                    const { pre, ptr, rest } = this.cut(e);
                    // A slice of all of a string is that string.
                    if (ptr !== null && (e.op === 'slice' || e.op === 'substring')) return seq(pre, `es_${e.op}(${ptr}, ${rest[0]}, ${n > 2 ? 1 : 0}, ${n > 2 ? rest[1] : '0.0'})`);
                    return `es_span_str(${this.cutOf(e)})`;
                }
                if (e.op === 'toUpperCase' || e.op === 'toLowerCase') {
                    const { pre, s, ptr } = this.cut(e);
                    return seq(pre, ptr === null ? `es_case(${s}, NULL, ${e.op === 'toUpperCase' ? 1 : 0})` : `es_str_case(${ptr}, ${e.op === 'toUpperCase' ? 1 : 0})`);
                }
                const { pre, vals: a } = this.strArgs(e);
                const made = ((): string | null => {
                    switch (e.op) {
                        case 'fromNumber': return `es_num_str(${a[0]})`;
                        case 'fromBool': return `es_bool_str(${a[0]})`;
                        case 'toFixed': return `es_span_str(es_span_fixed(${a[0]}, ${a[1]}, ${this.units('ES_FIXED_UNITS')}))`;
                        case 'toRadix': return `es_radix_str(${a[0]}, ${a[1]})`;
                        case 'show': return `es_retain(es_str_real(${a[0]}))`;
                        case 'fromCharCode': return n === 0 ? 'ES_STR_EMPTY' : `es_from_codes((const double[]){ ${a.join(', ')} }, ${n}u)`;
                        default: return null;
                    }
                })();
                if (made) return seq(pre, made);
                break;
            }
            default: break;
        }
        throw new Error(`codegen: ${e.e} does not make a string`);
    }

    /** `v`, the C of what `e` says to be one of several types, as that. */
    private mixed(e: Expr & { e: 'mix' }, v: string): string {
        return this.boxedAs(e.v.type, v);
    }

    /** `v`, the C of a value of type `t`, as one that says which type it is of: no count is taken or given. */
    private boxedAs(t: EirType, v: string): string {
        switch (t.k) {
            case 'mix': return v;
            case 'f64': return t.nil ? `es_any_nilnum(${v})` : `es_any_num(${v})`;
            case 'bool': return `es_any_bool(${v})`;
            case 'string': return `es_any_str(${v})`;
            case 'set': case 'map': return `es_any_ref(ES_ANY_T_COLL, ${v})`;
            default: return `es_any_ref(${MIX_TAG[mixKind(withNil(t, 0))!]}, ${v})`;
        }
    }

    /** `v`, the C of what a boxed element, key or value is held as, as the `t` it is, nothing as that type holds it. */
    private unboxedAs(t: EirType, v: string): string {
        switch (t.k) {
            case 'mix': return v;
            case 'f64': return `es_any_to_num(${v})`;
            case 'bool': return `es_any_to_bool(${v})`;
            case 'string': return `es_any_to_str(${v})`;
            default: return `((${cType(t)})es_any_to_ref(${v}))`;
        }
    }

    /** An argument as it stands in C, `x` an element, a key or a value `boxed` where its kind of collection boxes it. */
    private givenAs(c: string, x: Expr, boxed: boolean): string {
        const held = isRef(x.type) ? (x.type.k === 'obj' ? `(es_obj *)${c}` : c) : coerce(c, x.type, x.type.k === 'bool' ? BOOL : F64);
        return boxed ? this.boxedAs(x.type, held) : held;
    }

    /** `v`, the C of one of several types, as the one `e` says it is. */
    protected picked(e: Expr & { e: 'pick' }, v: string): string {
        if (e.v.type.k === 'mix' && e.v.type.open) return this.pickedOpen(e.type, v);
        switch (e.type.k) {
            case 'f64': return `es_any_as_num(${v})`;
            case 'bool': return `es_any_as_bool(${v})`;
            case 'string': return `es_any_as_str(${v})`;
            default: return `((${cType(e.type)})es_any_as_ref(${v}, ${MIX_TAG[mixKind(withNil(e.type, 0))!]}))`;
        }
    }

    /** `v`, one of any type, as the `t` it is said to be: another is no number, false, or undefined, which what reads it throws for. */
    private pickedOpen(t: EirType, v: string): string {
        if (t.k === 'f64') return t.nil ? `es_any_to_num(${v})` : `es_any_as_num(${v})`;
        if (t.k === 'bool') return t.nil ? `es_any_flag(${v})` : `es_any_as_bool(${v})`;
        if (t.k === 'string') return t.nil ? `es_any_to_str(${v})` : `es_any_as_str(${v})`;
        const x = this.temp('n');
        this.decls.push(`es_any ${x} = 0;`);
        const def = t.k === 'obj' ? this.unit.structDefs.get(t.name)! : null;
        const as = def ? def.fn ? `es_any_as_fn(${x})` : `es_any_as_shape(${x}, ${shapeNumber(this.unit.structDefs.values(), def.name)}u)`
            : `es_any_as_ref(${x}, ${t.k === 'set' || t.k === 'map' ? 'ES_ANY_T_COLL' : MIX_TAG[mixKind(withNil(t, 0))!]})`;
        return `(${x} = ${v}, (${cType(t)})es_any_or_nil(${x}, ${as}, ${t.nil ? 1 : 0}))`;
    }

    protected kindOf(e: Expr & { e: 'is' }): string {
        const k = this.temp('k');
        this.decls.push(`es_any ${k} = 0;`);
        const is = e.kinds.map((x) => (x === 'fn' || x === 'tuple' ? `es_any_shape_is(${k}, ES_SHAPE_${x.toUpperCase()})` : x === 'ref' ? `ES_ANY_IS_REF(${k})`
            : e.shape ? `es_any_of_shape(${k}, ${shapeNumber(this.unit.structDefs.values(), e.shape)}u)` : x === 'num' ? `ES_ANY_IS_NUM(${k})` : `ES_ANY_TAG(${k}) == ${MIX_TAG[x]}`));
        return `(${k} = ${this.borrowed(e.v)}, ${is.length > 0 ? is.join(' || ') : '0'})`;
    }

    protected mixValue(e: Expr & { e: 'mop' }): string {
        const { pre, vals } = this.ordered(e.args, (c) => c, true);
        return seq(pre, `es_any_${e.op}(${vals.join(', ')})`);
    }

    private mixText(e: Expr & { e: 'mop' }): string {
        return `es_any_text(${this.borrowed(e.args[0]!)})`;
    }

    /** `v`, what `e` reads, thrown for where it is nothing, unless the analysis knows it is something. */
    protected needed(e: Expr & { e: 'needs' }, v: string): string {
        return this.mayBeUndefined(e.v) ? this.defined(v, e.type, e.write ? 2 : 1, e.name) : v;
    }

    /** undefined or null, as a value of its type holds it. */
    protected nothing(e: Expr & { e: 'nil' }): string {
        const undef = e.which === 1;
        switch (e.type.k) {
            case 'f64': return undef ? 'ES_NUM_UNDEF' : 'ES_NUM_NULL';
            case 'bool': return undef ? '2' : '3';
            case 'string': return undef ? 'ES_STR_UNDEF' : 'ES_STR_NULL';
            case 'mix': return undef ? 'ES_ANY_UNDEF' : 'ES_ANY_NULL';
            default: return `((${cType(e.type)})(uintptr_t)${undef ? 'ES_NIL_MAX' : 'ES_NIL_NULL'})`;
        }
    }

    /** `e`'s value taken into its local, then what reads it; `body` gives that once the local is written. */
    protected bound(e: Expr & { e: 'bind' }, body: () => string): string {
        const l = this.local(e.id);
        if (!isRef(l.type)) { const v = this.localValue(l, e.v); return `(${this.lname(l.id)} = ${v}, ${body()})`; }
        if (this.spanLocals.has(l.id)) { const v = this.span(e.v, false); return `(${cName(l)} = ${v}, ${body()})`; }
        if (this.borrows.has(l.id)) { const v = this.borrowed(e.v); return `(${cName(l)} = ${v}, ${body()})`; }
        const t = this.temp('s');
        const v = this.strOwned(e.v);
        return `({ ${cType(l.type)}${t} = ${v}; ${refFns(l.type).release}(${cName(l)}); ${cName(l)} = ${t}; ${body()}; })`;
    }

    /** Whether `e.v` is undefined, null or either. */
    protected isNil(e: Expr & { e: 'isnil' }): string {
        const t = e.v.type;
        const span = t.k === 'string' ? this.spanMade(e.v, false) : null;
        if (span !== null) {
            const x = this.temp('q');
            this.decls.push(`es_span ${x} = { NULL, 0u };`);
            return `(${x} = ${span}, ${{ 1: `${x}.len == ES_SPAN_UNDEF`, 2: `${x}.len == ES_SPAN_NULL`, 3: `${x}.len >= ES_SPAN_NULL` }[e.which]})`;
        }
        const v = isRef(t) ? this.borrowed(e.v) : this.expr(e.v);
        // What the analysis rules out is not asked, though what makes it still runs.
        if (this.view && !this.mayBeUndefined(e.v)) return `((void)${v}, 0)`;
        if (t.k === 'f64') return `es_num_nil(${v}, ${e.which})`;
        if (t.k === 'bool') return `es_bool_nil(${v}, ${e.which})`;
        if (t.k === 'mix') return `es_any_nil(${v}, ${e.which})`;
        const s = this.temp('q');
        this.decls.push(`${cType(t)}${s} = NULL;`);
        const is = t.k === 'string' ? { 1: `${s} == ES_STR_UNDEF`, 2: `${s} == ES_STR_NULL`, 3: `es_str_nil(${s})` }[e.which]
            : { 1: `(uintptr_t)${s} == ES_NIL_MAX`, 2: `(uintptr_t)${s} == ES_NIL_NULL`, 3: `!ES_HELD(${s})` }[e.which];
        return `(${s} = ${v}, ${is})`;
    }

    /** `e.v` typed otherwise as to nothing: held alike, but a number or a boolean read as plain is converted as JS's operators do. */
    protected retyped(e: Expr & { e: 'as' }): string {
        const v = this.expr(e.v);
        if (e.type.nil || !e.v.type.nil || (this.view && !this.mayBeUndefined(e.v))) return v;
        return e.type.k === 'f64' ? `es_num_of(${v})` : `(${v} == 1)`;
    }

    /** An array operation's arguments in order: arrays and objects borrowed, numbers as doubles. */
    protected listArgs(e: Expr & { e: 'lop' }): { pre: string[]; vals: string[] } {
        // An array operation counts what it keeps before it lets go of what it replaces (runtime/reflist.h).
        const list = (e.op === 'make' ? e.type : e.args[0]!.type) as EirType & { k: 'list' };
        const elems: ReadonlySet<Expr> = new Set(nativeElem(list.elem) ? [] : e.args.filter((_, k) => e.op === 'make' || (k > 0 && (e.op === 'push' || (k === 1 && ['indexOf', 'includes', 'fill'].includes(e.op)) || (k === 2 && e.op === 'set')))));
        return this.ordered(e.args, (c, x) => this.givenAs(c, x, elems.has(x)), true);
    }

    /** A new object held by reference: its fields in the order written, then made. */
    protected objectMade(e: Expr & { e: 'object' }): string {
        const name = (e.type as { name: string }).name;
        const { pre, vals } = this.ordered(e.fields.map(([, v]) => v), (c, x) => (isRef(x.type) ? c : coerce(c, x.type, x.type.k === 'bool' ? BOOL : F64)), true);
        const at = new Map(e.fields.map(([f], k) => [f, vals[k]!]));
        const def = this.unit.structDefs.get(name)!;
        return seq(pre, `es_new_${name}(${def.fields.map(([f]) => at.get(f)!).join(', ')})`);
    }

    /** `o.f = v` of an array or object: the new one counted, then the old one let go (they may be one). */
    protected refFieldSet(e: Expr & { e: 'oop' }): string {
        const [o, v] = [e.args[0]!, e.args[1]!];
        // `o.f += s`: the field's own string, added to where it is.
        const rest = v.type.k !== 'string' || this.writes(o) || this.writes(v) ? null
            : this.added(v, (x) => x.e === 'oop' && x.op === 'get' && x.field === e.field && JSON.stringify(x.args[0]) === JSON.stringify(o));
        if (rest) {
            const t = this.temp('o');
            const nil = this.mayBeUndefined(o) ? this.throwNil(t, 1, e.field) : '';
            return `({ ${cType(o.type)}${t} = ${this.borrowed(o)}; ${nil}${t}->${cField(e.field)} = ${this.appended(`${t}->${cField(e.field)}`, rest)}; (void)0; })`;
        }
        const { pre, vals: [oc, vc] } = this.ordered(e.args, (c) => c, true);
        const t = this.temp('o');
        const val = this.temp('w');
        const old = this.temp('w');
        const f = refFns(v.type);
        return seq(pre, `({ ${cType(o.type)}${t} = ${oc}; ${cType(v.type)}${val} = ${vc}; ${cType(v.type)}${old}; `
            + (this.mayBeUndefined(o) ? this.throwNil(t, 2, e.field) : '')
            + `${old} = ${t}->${cField(e.field)}; ${t}->${cField(e.field)} = ${f.retain}(${val}); ${f.release}(${old}); })`);
    }

    /** An object operation: a field read or written, two objects compared. */
    protected objValue(e: Expr & { e: 'oop' }): string {
        const o = e.args[0]!;
        if (e.op === 'same') {
            const { pre, vals: [a, b] } = this.ordered(e.args, (c) => c, true);
            return seq(pre, a === b ? `((void)${a}, 1)` : `((void *)${a} == (void *)${b})`);
        }
        if (e.op === 'get') {
            // An object read for its field alone is borrowed: nothing runs between the read and the field's.
            const base = this.writes(o) ? this.expr(o) : this.borrowed(o);
            // Which function it is, read of whatever environment it has.
            if (o.type.k === 'obj' && this.unit.structDefs.get(o.type.name)?.fn) return `es_fn_id(${this.mayBeUndefined(o) ? this.defined(base, o.type, 1, e.field) : base})`;
            const read = `(${this.mayBeUndefined(o) ? this.defined(base, o.type, 1, e.field) : base}->${cField(e.field)})`;
            // A boolean one of its types has not is no true, and a number is NaN, as arithmetic takes undefined.
            if (!e.lacks || e.type.nil) return read;
            return e.type.k === 'bool' ? `(${read} == 1)` : e.type.k === 'f64' ? `es_num_of(${read})` : read;
        }
        const v = e.args[1]!;
        if (isRef(v.type)) return this.refFieldSet(e);
        const want = v.type.k === 'bool' ? BOOL : F64;
        // An object written borrowed when nothing that runs before the write can let go of it.
        const borrowed = !this.writes(v) && !this.writes(o);
        const { pre, vals: [oc, vc] } = borrowed
            ? { pre: [], vals: [this.borrowed(o), coerce(this.expr(v), v.type, want)] }
            : this.ordered(e.args, (c, x) => (x === v ? coerce(c, x.type, want) : c));
        // The value first, as JS takes it before it finds no object to write it to.
        const t = this.temp('o');
        const val = this.temp('w');
        const test = this.mayBeUndefined(o) ? this.throwNil(t, 2, e.field) : '';
        return seq(pre, `({ ${cType(o.type)}${t} = ${oc}; ${decl(cType(want), val)} = ${vc}; ${test}${t}->${cField(e.field)} = ${val}; })`);
    }

    /** An array operation that makes an array, as its receiver owns it. */
    protected listOwned(e: Expr & { e: 'lop' }): string {
        const { pre, vals: a } = this.listArgs(e);
        const opt = (i: number): string => (a.length > i ? `1, ${a[i]}` : '0, 0.0');
        const list = e.op === 'make' ? e.type : e.args[0]!.type;
        const L = (op: string): string => listFn(list, op);
        const elem = list.k === 'list' ? list.elem.k : 'f64';
        const boxed = list.k === 'list' && !nativeElem(list.elem);
        const body = ((): string => {
            switch (e.op) {
                case 'make': return a.length === 0 ? `${L('new')}(0u)`
                    : `${L('make')}((${boxed ? 'const es_any' : elem === 'obj' ? 'es_obj *const' : elem === 'string' ? 'es_str *const' : 'const double'}[]){ ${a.join(', ')} }, ${a.length}u)`;
                case 'slice': return `${L('slice')}(${a[0]}, ${opt(1)}, ${opt(2)})`;
                // The same array back: one more count, for the receiver to own.
                case 'fill': return `${L('retain')}(${L('fill')}(${a[0]}, ${a[1]}, ${opt(2)}, ${opt(3)}))`;
                // An element of an array of objects, counted once more for the receiver; pop hands its count over.
                case 'get': case 'at': {
                    const at = elementRead(L, e.op, a[0]!, a[1]!);
                    return boxed ? `${refFns(e.type).retain}(${this.unboxedAs(e.type, at)})` : elem === 'string' ? `es_retain(${at})` : `((${cType(e.type)})es_obj_retain(${at}))`;
                }
                case 'pop': return boxed ? this.unboxedAs(e.type, `es_alist_pop(${a[0]})`) : elem === 'string' ? `es_slist_pop(${a[0]})` : `((${cType(e.type)})es_olist_pop(${a[0]}))`;
                default: throw new Error(`codegen: list.${e.op} makes no array`);
            }
        })();
        return seq(pre, body);
    }

    /** An array operation that answers a number, a boolean, or nothing. */
    protected listValue(e: Expr & { e: 'lop' }): string {
        const { pre, vals: a } = this.listArgs(e);
        const opt = (i: number): string => (a.length > i ? `1, ${a[i]}` : '0, 0.0');
        const L = (op: string): string => listFn(e.args[0]!.type, op);
        const boxed = e.args[0]!.type.k === 'list' && !nativeElem(e.args[0]!.type.elem);
        const body = ((): string => {
            switch (e.op) {
                // An element of an array of objects, borrowed: only an object's field read takes one so.
                case 'get': case 'at': if (boxed) return this.unboxedAs(e.type, elementRead(L, e.op, a[0]!, a[1]!));
                    return elementRead(L, e.op, a[0]!, a[1]!, e.type.k === 'f64' && e.type.nil ? '_nil' : '');
                case 'holds': return `${L(e.op)}(${a[0]}, ${a[1]})`;
                case 'length': return `${L('length')}(${a[0]})`;
                case 'set': return `${L('set')}(${a[0]}, ${a[1]}, ${a[2]})`;
                case 'setLength': return `${L('set_length')}(${a[0]}, ${a[1]})`;
                case 'push': {
                    if (a.length === 2) return `${L('push')}(${a[0]}, ${a[1]})`;
                    if (a.length === 1) return `${L('length')}(${a[0]})`;
                    // Every value taken before any is pushed, as JS takes them, into the statement's own array.
                    const v = this.temp('v');
                    const k = e.args[1]!.type.k;
                    this.decls.push(`${boxed ? 'es_any ' : k === 'obj' ? 'es_obj *' : k === 'string' ? 'es_str *' : 'double '}${v}[${a.length - 1}] = { 0 };`);
                    return `(${a.slice(1).map((x, k) => `${v}[${k}] = ${x}`).join(', ')}, ${L('push_n')}(${a[0]}, ${v}, ${a.length - 1}u))`;
                }
                case 'pop': return boxed ? this.unboxedAs(e.type, `es_alist_pop(${a[0]})`) : `es_list_pop${e.type.nil ? '_nil' : ''}(${a[0]})`;
                case 'indexOf': return `${L('index_of')}(${a[0]}, ${a[1]}, ${opt(2)})`;
                case 'includes': return `${L('includes')}(${a[0]}, ${a[1]}, ${opt(2)})`;
                // An array is itself: said so, as C warns of a comparison with itself.
                case 'same': return a[0] === a[1] ? `((void)${a[0]}, 1)` : `(${a[0]} == ${a[1]})`;
                default: throw new Error(`codegen: list.${e.op} makes an array`);
            }
        })();
        return seq(pre, body);
    }

    /** A held typed array's operation's arguments in order: arrays borrowed, numbers as doubles. */
    protected bufArgs(e: Expr & { e: 'bop' }): { pre: string[]; vals: string[] } {
        return this.ordered(e.args, (c, x) => (isRef(x.type) ? c : coerce(c, x.type, F64)), true);
    }

    /** Where `test` does not hold, a RangeError, its kind in es_thrown. */
    private ranged(test: string, kind: 5 | 6): string {
        return `if (!${test}) { es_throw(${kind}, 0u); goto ${this.throwTo()}; }`;
    }

    /** One that answers a typed array, as its receiver owns it. */
    protected bufOwned(e: Expr & { e: 'bop' }): string {
        const { pre, vals: a } = this.bufArgs(e);
        const k = BUF_KIND[(e.type as { elem: ArrayElem }).elem];
        const end = (at: number): string => `${a[at] ?? '0.0'}, ${a.length > at + 1 ? 1 : 0}, ${a[at + 1] ?? '0.0'}`;
        const body = ((): string => {
            switch (e.op) {
                case 'make': { const n = this.temp('n'); return `({ double ${n} = ${a[0]}; ${this.ranged(`es_buf_ok(${n})`, 5)} es_buf_new(${k}, ${n}); })`; }
                case 'copy': {
                    const from = e.args[0]!.type;
                    return from.k === 'buf' ? `es_buf_copy(${k}, ${BUF_KIND[from.elem]}, ${a[0]})` : `es_buf_of_list(${k}, ${a[0]})`;
                }
                case 'fill': return `es_buf_retain(es_buf_fill(${k}, ${a[0]}, ${a[1]}, ${end(2)}))`;
                case 'slice': return `es_buf_slice(${k}, ${a[0]}, ${end(1)})`;
                case 'subarray': return `es_buf_sub(${k}, ${a[0]}, ${end(1)})`;
                default: throw new Error(`codegen: buf.${e.op} makes no typed array`);
            }
        })();
        return seq(pre, body);
    }

    /** One that answers a number, a boolean or nothing. */
    protected bufValue(e: Expr & { e: 'bop' }): string {
        const { pre, vals: a } = this.bufArgs(e);
        const { elem } = e.args[0]!.type as { elem: ArrayElem };
        const body = ((): string => {
            switch (e.op) {
                case 'get': return `es_b${e.type.nil ? 'nil' : 'get'}_${elem}(${a[0]}, ${a[1]})`;
                case 'set': return `es_bset_${elem}(${a.join(', ')})`;
                case 'length': return `es_i2d(${a[0]}->len)`;
                case 'same': return a[0] === a[1] ? `((void)${a[0]}, 1)` : `(${a[0]} == ${a[1]})`;
                case 'setAll': {
                    const from = e.args[1]!.type;
                    const [b, src, at] = [this.temp('o'), this.temp('w'), this.temp('n')];
                    const fits = this.ranged(`es_buf_fits(${b}, ${src}->len, ${at})`, 6);
                    return `({ es_buf *${b} = ${a[0]}; ${cType(from)}${src} = ${a[1]}; double ${at} = ${a[2]}; ${fits} `
                        + `${from.k === 'buf' ? `es_buf_set(${BUF_KIND[elem]}, ${b}, ${BUF_KIND[from.elem]}, ${src}, ${at})` : `es_buf_set_list(${BUF_KIND[elem]}, ${b}, ${src}, ${at})`}; })`;
                }
                default: throw new Error(`codegen: buf.${e.op} answers a typed array`);
            }
        })();
        return seq(pre, body);
    }

    /** A collection operation's arguments in order: collections, strings and objects borrowed, keys as doubles. */
    protected collArgs(e: Expr & { e: 'cop' }): { pre: string[]; vals: string[] } {
        // Each operation counts what it keeps before it lets go of what it replaces (runtime/collection.h).
        const kind = collKind(e.op === 'make' ? e.type : e.args[0]!.type);
        const keyed = e.op === 'has' || e.op === 'add' || e.op === 'set' || e.op === 'get' || e.op === 'delete';
        return this.ordered(e.args, (c, x) => this.givenAs(c, x, (keyed && x === e.args[1] && kind[0] === 'm') || (e.op === 'set' && x === e.args[2] && kind[1] === 'm')), true);
    }

    /** A collection operation that answers a collection, a string or an object, as its receiver owns it. */
    protected collOwned(e: Expr & { e: 'cop' }): string {
        if (e.op === 'make') return `${collC(e.type)}_new()`;
        if (e.op === 'copy') { const { pre, vals } = this.collArgs(e); return seq(pre, `${collC(e.type)}_copy(${vals[0]})`); }
        if (e.op === 'get' || e.op === 'keyAt' || e.op === 'valueAt') return `${refFns(e.type).retain}(${this.borrowed(e)})`;
        throw new Error(`codegen: coll.${e.op} makes no counted value`);
    }

    /** A collection operation, its answer as the collection holds it (a string or object borrowed). */
    protected collValue(e: Expr & { e: 'cop' }): string {
        const { pre, vals: a } = this.collArgs(e);
        const C = collC(e.args[0]!.type), kind = collKind(e.args[0]!.type);
        const body = ((): string => {
            switch (e.op) {
                case 'get': return kind[1] === 'm' ? this.unboxedAs(e.type, `${C}_get(${a.join(', ')})`) : `${C}_get(${a.join(', ')})`;
                case 'has': case 'add': case 'set': case 'delete': case 'clear': case 'size': case 'slots':
                    return `${C}_${e.op}(${a.join(', ')})`;
                case 'liveAt': return `${C}_live_at(${a[0]}, ${a[1]})`;
                case 'keyAt': { const at = `${C}_key_at(${a[0]}, ${a[1]})`; return kind[0] === 'm' ? this.unboxedAs(e.type, at) : at; }
                case 'valueAt': { const at = `${C}_val_at(${a[0]}, ${a[1]})`; return kind[1] === 'm' ? this.unboxedAs(e.type, at) : at; }
                default: throw new Error(`codegen: coll.${e.op} answers a collection`);
            }
        })();
        return seq(pre, body);
    }

    /** A string operation's arguments in order: strings borrowed, numbers as doubles, booleans as ints. */
    protected strArgs(e: Expr & { e: 'strop' }): { pre: string[]; vals: string[] } {
        const show = (c: string, x: Expr): string => (x.type.k === 'string' ? c : x.type.k === 'bool' ? coerce(c, x.type, BOOL) : coerce(c, x.type, F64));
        // A method of undefined (an array's element that is not there) throws when it is read, before any argument
        // is taken (STR_RECEIVER_OPS), where the module has such elements: the receiver is held and tested first,
        // the rest taken after it by C's comma.
        // A string operation lets go of nothing: its strings are borrowed where nothing else writes.
        if (!this.unit.undefStrings || !STR_RECEIVER_OPS.has(e.op) || !this.mayBeUndefined(e.args[0]!)) return this.ordered(e.args, show, true);
        const v = this.temp('u');
        this.decls.push(`es_str *${v} = NULL;`);
        const receiver = e.args.some((x) => this.writes(x)) ? this.expr(e.args[0]!) : this.borrowed(e.args[0]!);
        const test = `(void)(${v} = ${receiver}, es_str_nil(${v}) ? (es_throw(${v} == ES_STR_UNDEF ? 1 : 3, ${this.throwName(e.op)}u), ({ goto ${this.throwTo()}; 0; })) : 0)`;
        const rest = this.ordered(e.args.slice(1), show, true);
        return { pre: [test, ...rest.pre], vals: [v, ...rest.vals] };
    }

    /**
     * What a method of a string reads from and its other arguments: the string where it stands in C (`ptr`) or a span
     * no string was made for, and `s` either way as a span. Where it may be nothing it is held and tested first (strArgs).
     */
    protected cut(e: Expr & { e: 'strop' }): { pre: string[]; s: string; ptr: string | null; rest: string[] } {
        const r = e.args[0]!;
        const made = this.writes(e) ? null : this.spanMade(r, false);
        if (made === null) {
            const { pre, vals: [ptr, ...rest] } = this.strArgs(e);
            return { pre, s: `es_span_of(${ptr!})`, ptr: ptr!, rest };
        }
        const rest = this.ordered(e.args.slice(1), (c, x) => (isRef(x.type) ? c : coerce(c, x.type, F64)), true);
        if (!this.unit.undefStrings || !this.mayBeUndefined(r)) return { pre: rest.pre, s: made, ptr: null, rest: rest.vals };
        const v = this.temp('u');
        this.decls.push(`es_span ${v} = { NULL, 0u };`);
        const test = `(void)(${v} = ${made}, ${v}.len >= ES_SPAN_NULL ? (es_throw(${v}.len == ES_SPAN_UNDEF ? 1 : 3, ${this.throwName(e.op)}u), ({ goto ${this.throwTo()}; 0; })) : 0)`;
        return { pre: [test, ...rest.pre], s: v, ptr: null, rest: rest.vals };
    }

    /** What `e`, one of CUTS, cuts out of its string, as a span. */
    private cutOf(e: Expr & { e: 'strop' }): string {
        const { pre, s, ptr, rest } = this.cut(e);
        const n = e.args.length;
        const whole = e.op !== 'at' || this.writes(e) ? null : this.intExpr(e.args[1]!);
        return seq(pre, e.op === 'charAt' ? `es_span_char(${s}, ${rest[0]})`
            : e.op !== 'at' ? `es_span_${e.op}(${s}, ${rest[0]}, ${n > 2 ? 1 : 0}, ${n > 2 ? rest[1] : '0.0'})`
                : whole === null ? `es_span_at_num(${s}, ${rest[0]})`
                    // Inside, the unit itself.
                    : this.view?.insideIndex.has(e.args[1]!) ? `es_span_units(${ptr ? `(${ptr})->u` : `(${s}).u`} + ${whole}, 1u)` : `es_span_at(${s}, ${whole})`);
    }

    /**
     * The string locals of `f` read only where a span will do: none of them needs a string of its own for a part of
     * another (ownership.ts says whether that one is there for as long).
     */
    protected spanReads(f: EirFn): Set<number> {
        const out = new Set<number>();
        const bad = new Set<number>();
        const cuts = (e: Expr): boolean => (e.e === 'as' ? cuts(e.v) : e.e === 'strop' && CUTS.has(e.op));
        const visit = (e: Expr, will: boolean): void => {
            if (e.e === 'read') { if (!will && e.place.p === 'local') bad.add(e.place.id); return; }
            if (e.e === 'as') { visit(e.v, will); return; }
            if (e.e === 'bind') bad.add(e.id);
            const reads = e.e === 'strop' && (e.op === 'concat' || e.op === 'plus' || !this.writes(e));
            partsOf(e).forEach((x, k) => visit(x, e.e === 'isnil' || (reads && (k === 0 || (k === 1 && !STR_RECEIVER_OPS.has(e.op)) || (k === 1 && SEEKS.has(e.op))))));
        };
        const each = (list: readonly Stmt[]): void => list.forEach((s) => {
            exprsOf(s).forEach((e) => visit(e, false));
            const [id, v] = s.s === 'let' ? [s.id, s.value] : s.s === 'assign' && s.target.p === 'local' ? [s.target.id, s.value] : [null, null];
            if (id !== null && v.type.k === 'string' && cuts(v)) out.add(id);
            if (s.s === 'try' && s.caught !== null) bad.add(s.caught);
            bodiesOf(s).forEach(each);
        });
        each(f.body);
        return new Set([...out].filter((id) => !bad.has(id)));
    }

    /** Whether `e` cuts a part out of a string and nothing in it writes: what a local of spanReads may hold. */
    protected cutsPart(e: Expr): boolean { return e.e === 'strop' && CUTS.has(e.op) && !this.writes(e); }

    /** What is joined by `e`, in order: a join of a join is of all their parts, and texts beside each other are one. */
    private partsOfText(e: Expr): Expr[] {
        if (e.e !== 'strop' || (e.op !== 'concat' && e.op !== 'plus')) return e.e === 'text' && e.value === '' ? [] : [e];
        const out: Expr[] = [];
        for (const p of e.args.flatMap((a) => this.partsOfText(a))) {
            const last = out[out.length - 1];
            if (last?.e === 'text' && p.e === 'text') out[out.length - 1] = { ...last, value: last.value + p.value };
            else out.push(p);
        }
        return out;
    }

    /** Units of the statement's own, `n` of them, for a span to be written in. */
    private units(n: number | 'ES_NUM_UNITS' | 'ES_FIXED_UNITS'): string {
        const b = this.temp('b');
        this.decls.push(`uint16_t ${b}[${n}];`);
        return b;
    }

    /**
     * `e`, a string only read before the statement ends, as a span: what a slice, a unit or a number's text is made
     * for is there without a string of its own. `text` where nothing is to be its text ("undefined"). Null where it
     * is best read as the string it is, or where something in it writes.
     */
    private spanMade(e: Expr, text: boolean): string | null {
        if (e.e === 'as') return this.spanMade(e.v, text);
        const shown = (s: string): string => (text && this.mayBeUndefined(e) ? `es_span_shown(${s})` : s);
        if (e.e === 'read') return e.place.p === 'local' && this.spanLocals.has(e.place.id) ? shown(cName(this.local(e.place.id))) : null;
        if (e.e !== 'strop' || this.writes(e)) return null;
        const n = e.args.length;
        switch (e.op) {
            case 'at': return shown(this.cutOf(e));
            case 'charAt': case 'slice': case 'substring': return this.cutOf(e);
            case 'fromNumber': return `es_span_num(${coerce(this.expr(e.args[0]!), e.args[0]!.type, F64)}, ${this.units('ES_NUM_UNITS')})`;
            case 'toFixed': return `es_span_fixed(${this.strArgs(e).vals.join(', ')}, ${this.units('ES_FIXED_UNITS')})`;
            case 'fromCharCode': {
                if (n === 0 || n > 16) return null;
                const { vals } = this.strArgs(e);
                return `es_span_codes(${this.units(n)}, (const double[]){ ${vals.join(', ')} }, ${n}u)`;
            }
            // Nothing's units are its text.
            case 'show': return this.span(e.args[0]!, true);
            case 'fromBool': return `es_span_of(${this.strBorrow(e)})`;
            default: return null;
        }
    }

    /** `e`, a string read before the statement ends and nothing else in the operation writing, as a span. */
    protected span(e: Expr, text: boolean): string {
        return this.spanMade(e, text) ?? (text || !this.mayBeUndefined(e) ? `es_span_of(${this.borrowed(e)})` : `es_span_val(${this.borrowed(e)})`);
    }

    /** `parts` as an array of spans, in JS's order. */
    private spans(parts: readonly Expr[]): { pre: string[]; list: string } {
        const list = (xs: readonly string[]): string => `(const es_span[]){ ${xs.join(', ')} }, ${xs.length}u`;
        if (!parts.some((p) => this.writes(p))) return { pre: [], list: list(parts.map((p) => this.span(p, true))) };
        // A number's text is made of the number, held in its turn like the rest.
        const of = (p: Expr): Expr => (p.e === 'strop' && p.op === 'fromNumber' ? p.args[0]! : p);
        const { pre, vals } = this.ordered(parts.map(of), (c, x, k) => (isRef(x.type) ? (parts[k]!.e === 'read' ? this.spanMade(parts[k]!, true) : null) ?? `es_span_of(${c})` : `es_span_num(${coerce(c, x.type, F64)}, ${this.units('ES_NUM_UNITS')})`));
        return { pre, list: list(vals) };
    }

    /** `a + b + ...` as one string, made once; two that are strings already may be one of them. */
    private joined(e: Expr & { e: 'strop' }): string {
        const parts = this.partsOfText(e);
        const plain = (p: Expr): boolean => (p.e === 'read' ? this.spanMade(p, true) === null : p.e !== 'strop' || p.op === 'concat' || p.op === 'plus');
        if (parts.length < 2 || (parts.length === 2 && parts.every(plain))) {
            const { pre, vals: a } = this.ordered(e.args, (c) => c, true);
            return seq(pre, `es_concat(${a[0]}, ${a[1]})`);
        }
        const { pre, list } = this.spans(parts);
        return seq(pre, `es_join(${list})`);
    }

    /**
     * What `value` adds to the end of what it starts with, `starts` saying whether a part is that; null where it is
     * no such join. What it starts with is then added to where it is, if nothing else holds it (string.h es_append).
     */
    protected added(value: Expr, starts: (first: Expr) => boolean): Expr[] | null {
        if (value.e !== 'strop' || (value.op !== 'concat' && value.op !== 'plus')) return null;
        const [first, ...rest] = this.partsOfText(value);
        const bare = (x: Expr): Expr => (x.e === 'as' ? bare(x.v) : x);
        return first && rest.length > 0 && starts(bare(first)) ? rest : null;
    }

    /** `held`, a place owning its string, added to: the place's new value, what is added evaluated before it is touched. */
    protected appended(held: string, rest: readonly Expr[]): string {
        const { pre, list } = this.spans(rest);
        return seq(pre, `es_append(${held}, ${list})`);
    }

    /** Two strings compared where they stand, or null where either is of what writes. */
    private compared(e: Expr & { e: 'strop' }): string | null {
        if (!['eq', 'ne', 'lt', 'le', 'gt', 'ge'].includes(e.op) || this.writes(e)) return null;
        const bare = (x: Expr): Expr => (x.e === 'as' ? bare(x.v) : x);
        if (!e.args.some((x) => { const a = bare(x); return a.e === 'strop' || (a.e === 'read' && this.spanMade(a, false) !== null); })) return null;
        const [a, b] = e.args.map((x) => this.span(x, false));
        return e.op === 'ne' ? `(!es_span_eq(${a}, ${b}))` : `es_span_${e.op}(${a}, ${b})`;
    }

    /** `Number(s)`, `parseInt(s, radix)`: the number a string's text is, which of nothing is the word for it but to Number. */
    private numberRead(e: Expr & { e: 'strop' }): string {
        const text = e.op !== 'toNumber';
        const fn = e.op === 'toNumber' ? 'es_to_number' : e.op === 'parseFloat' ? 'es_parse_float' : 'es_parse_int';
        const last = e.op === 'parseInt' && e.args.length < 2 ? ', 0.0' : '';
        if (!this.writes(e)) {
            const { pre, vals } = this.ordered(e.args.slice(1), (c, x) => coerce(c, x.type, F64), true);
            return seq(pre, `${fn}(${[this.span(e.args[0]!, text), ...vals].join(', ')}${last})`);
        }
        const { pre, vals: [s, ...rest] } = this.strArgs(e);
        return seq(pre, `${fn}(${[`${text ? 'es_span_of' : 'es_span_val'}(${s})`, ...rest].join(', ')}${last})`);
    }

    /** A string operation that answers a number or a boolean. */
    protected strValue(e: Expr & { e: 'strop' }): string {
        const spans = this.compared(e);
        if (spans) return spans;
        if (e.op === 'toNumber' || e.op === 'parseFloat' || e.op === 'parseInt') return this.numberRead(e);
        // What is looked for is only read.
        const seeks = SEEKS.has(e.op) && !this.writes(e) ? this.span(e.args[1]!, true) : null;
        const of = seeks === null ? e : { ...e, args: [e.args[0]!, { e: 'const', value: 0, type: F64 } as Expr, ...e.args.slice(2)] };
        const opt = (i: number): string => (a.length > i ? `1, ${a[i]}` : '0, 0.0');
        const method = STR_RECEIVER_OPS.has(e.op) ? this.cut(of) : null;
        const { pre, vals: a } = method ? { pre: method.pre, vals: [method.s, ...method.rest] } : this.strArgs(e);
        const sought = (): string => seeks ?? `es_span_of(${a[1]})`;
        const body = ((): string => {
            switch (e.op) {
                case 'length': return method!.ptr === null ? `((double)(${a[0]}).len)` : `es_str_len(${method!.ptr})`;
                case 'charCodeAt': {
                    const i = this.writes(e) ? null : this.intExpr(e.args[1]!);
                    return i === null ? `es_char_code_at(${a[0]}, ${a[1]})` : `es_code_at(${a[0]}, ${i})`;
                }
                case 'indexOf': return `es_index_of(${a[0]}, ${sought()}, ${opt(2)})`;
                case 'lastIndexOf': return `es_last_index_of(${a[0]}, ${sought()}, ${opt(2)})`;
                case 'includes': return `(es_index_of(${a[0]}, ${sought()}, ${opt(2)}) >= 0.0)`;
                case 'startsWith': return `es_starts_with(${a[0]}, ${sought()}, ${opt(2)})`;
                case 'endsWith': return `es_ends_with(${a[0]}, ${sought()}, ${opt(2)})`;
                case 'eq': return `es_str_eq(${a[0]}, ${a[1]})`;
                case 'ne': return `(!es_str_eq(${a[0]}, ${a[1]}))`;
                // undefined against anything is false every way.
                case 'lt': case 'le': case 'gt': case 'ge': return `es_str_${e.op}(${a[0]}, ${a[1]})`;
                default: throw new Error(`codegen: '${e.op}' makes a string`);
            }
        })();
        return seq(pre, body);
    }
}
