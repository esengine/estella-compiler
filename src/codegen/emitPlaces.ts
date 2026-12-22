// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    codegen/emitPlaces.ts
 * @brief   Numbers and places: an expression in a representation, a field or an array element, operands in
 *          JS's order, a call to a module function.
 */
import { C_TYPE, wholeConst, type Repr as NumRepr } from '../reprs';
import type { FieldOffsets, Leaf } from '../abi';
import { num } from '../runtime';
import { bindsIn, BOOL, F64, readsLocal, type ArrayElem, type BitOp, type EirType, type Expr, type Place } from '../eir';
import { nothingYet, BIT_C, cField, cFn, cName, coerce, cType, decl, isRef, LOAD, mathC, offsetMacro } from './ctypes';
import { EmitterState, seq } from './emitState';

export abstract class PlaceEmitter extends EmitterState {
    /** An expression, as C (emitFn.ts). */
    abstract expr(e: Expr): string;
    /** A string, array or object as it is held where it is read (emitRefs.ts). */
    protected abstract borrowed(e: Expr): string;

    /** `e` as an int64, when it is computed as an integer (reprs.ts); null for a double. */
    protected intExpr(e: Expr): string | null {
        return this.reprs.int(e) ? this.as(e, 'i64') : null;
    }

    /** `e` in representation `to`, from its own: exact, so `to` must hold every value it has (reprs.ts says which do). */
    protected as(e: Expr, to: NumRepr): string {
        const r = this.reprs.of(e);
        if (to === 'f64') return coerce(this.expr(e), e.type, F64);
        if (r === 'f64') return `((${C_TYPE[to]})${coerce(this.expr(e), e.type, F64)})`;
        if (e.e === 'const') return to === 'i64' ? `${e.value as number}LL` : `${e.value as number}`;
        const c = this.intC(e, r);
        if (r === to) return c;
        // Widened through es_w64 (see there); narrowed by a cast, exact where reprs.ts holds the value in `to`.
        return to === 'i64' ? `es_w64(${c})` : `((${C_TYPE[to]})${c})`;
    }

    /** `e`'s 32 bits, as ToUint32 takes them: a cast of an integer, es_u32 of a double. */
    protected u32(e: Expr): string {
        if (e.e === 'const' && typeof e.value === 'number' && wholeConst(e.value)) return `${e.value >>> 0}u`;
        const r = this.reprs.of(e);
        return r === 'f64' ? `es_u32(${coerce(this.expr(e), e.type, F64)})` : r === 'u32' ? this.intC(e, r) : `((uint32_t)${this.intC(e, r)})`;
    }

    /** `e`, computed as an integer in `r`, its own representation. */
    protected intC(e: Expr, r: NumRepr): string {
        switch (e.e) {
            case 'const': return `${e.value as number}LL`;
            case 'read': {
                const id = (e.place as Place & { p: 'local' }).id;
                return this.lname(id);
            }
            case 'len': return `es_len64(${this.arrayOf(e.arr).name}_len)`;
            // Proved there (reprs.ts): the element itself, which a missing one's zero never stands for.
            case 'index': return this.rawRead(e);
            // Arithmetic in its own representation: int32 where reprs.ts proved nothing overflows it, else int64.
            case 'neg': return `(-${this.as(e.v, r)})`;
            case 'bin': {
                const bit = BIT_C[e.op as BitOp];
                if (!bit && (this.writes(e.l) || this.writes(e.r))) {
                    const { pre, vals: [l, rr] } = this.ordered([e.l, e.r], (c, x) => `((${C_TYPE[r]})${coerce(c, x.type, F64)})`);
                    return seq(pre, `(${l} ${e.op} ${rr})`);
                }
                if (!bit) return `(${this.as(e.l, r)} ${e.op} ${this.as(e.r, r)})`;
                if (this.writes(e.l) || this.writes(e.r)) {
                    const { pre, vals: [l, rr] } = this.ordered([e.l, e.r], (c, x) => `es_u32(${coerce(c, x.type, F64)})`);
                    return seq(pre, `${bit}(${l}, ${rr})`);
                }
                return `${bit}(${this.u32(e.l)}, ${this.u32(e.r)})`;
            }
            case 'call': {
                if (e.target.k !== 'math') break;
                const fn = mathC(e.target.fn, e.args.length);
                if (e.args.some((x) => this.writes(x))) {
                    const { pre, vals } = this.ordered(e.args, (c, x) => `es_u32(${coerce(c, x.type, F64)})`);
                    return seq(pre, `${fn}(${vals.join(', ')})`);
                }
                return `${fn}(${e.args.map((x) => this.u32(x)).join(', ')})`;
            }
            default: break;
        }
        throw new Error(`codegen: '${e.e}' is computed as ${r}, which nothing here writes`);
    }

    /** An integer `e` as the double JS has: a whole-number literal as itself. */
    protected intToDouble(e: Expr, r: NumRepr): string {
        if (e.e === 'const') return num(e.value as number);
        const c = this.intC(e, r);
        return r === 'i64' ? `es_i2d(${c})` : `((double)${c})`;
    }

    /**
     * Operands in JS's order. C leaves the order of a call's arguments and of
     * most operators' operands open; when one of them calls something that
     * may write memory, each before the last that it could change, or that
     * could change it, is held in a temp first, by C's comma, in order.
     * `show` gives an operand's C from its own C (or the temp's). With
     * `borrow`, the operation lets go of nothing before it has counted what
     * it keeps: where no operand writes, a string, array or object an operand
     * reads out of an array or a field is passed as it is held (`borrowed`).
     */
    protected ordered(parts: readonly Expr[], show: (c: string, e: Expr, k: number) => string, borrow = false): { pre: string[]; vals: string[] } {
        const pre: string[] = [];
        // A held typed array handed over as its elements and length: held first, as it is read for both.
        if (parts.some((p) => p.e === 'view')) {
            const held = parts.map((p) => (p.e === 'view' ? p.v : p));
            const force = new Set(held.filter((_, k) => parts[k]!.e === 'view'));
            return this.inTurn(held, (c, _p, k) => (parts[k]!.e === 'view' ? `(${cType(parts[k]!.type)})${c}->data, ${c}->len` : show(c, parts[k]!, k)), force);
        }
        if (!parts.some((p) => this.writes(p))) {
            return { pre, vals: parts.map((p, k) => show(borrow && isRef(p.type) ? this.borrowed(p) : this.expr(p), p, k)) };
        }
        return this.inTurn(parts, show);
    }

    /** `parts` each held in turn before the last is taken, but one nothing after it can change; `force` held whatever it is. */
    private inTurn(parts: readonly Expr[], show: (c: string, e: Expr, k: number) => string, force: ReadonlySet<Expr> = new Set()): { pre: string[]; vals: string[] } {
        const pre: string[] = [];
        // A local is no callee's to change, but an assignment read as a value writes one.
        const later = parts.map((_, k) => new Set(parts.slice(k + 1).flatMap((p) => bindsIn(p).map((b) => b.id))));
        const kept = (p: Expr, k: number): boolean => this.stable(p) && !(later[k]!.size > 0 && readsLocal(p, later[k]!));
        const vals = parts.map((p, k) => {
            if (!force.has(p) && ((k === parts.length - 1 && force.size === 0) || kept(p, k) || p.type.k === 'array' || p.type.k === 'struct')) return show(this.expr(p), p, k);
            const h = this.temp('h');
            this.decls.push(isRef(p.type) ? `${cType(p.type)}${h} = ${nothingYet(p.type)};` : `${decl(cType(p.type), h)} = 0;`);
            pre.push(`${h} = ${this.expr(p)}`);
            return show(h, p, k);
        });
        return { pre, vals };
    }

    /** An access proved inside its array, or indexed by an int64, need not test the index as a double. */
    protected proven(index: Expr): boolean {
        return !!this.view?.insideIndex.has(index) || this.intExpr(index) !== null;
    }

    /** `base + ES_OFF_Comp_field` — one add against a constant, which is the point. */
    protected address(base: Place, path: readonly string[]): { addr: string; leaf: Leaf } {
        if (base.p !== 'local') throw new Error('codegen: a field base must be a local');
        const owner = this.owners.get(base.id);
        if (!owner) throw new Error(`codegen: local %${base.id} owns no fields`);
        const shape: FieldOffsets | undefined =
            this.unit.layout.comps.get(owner) ?? this.unit.layout.resources.get(owner);
        const leaf = shape?.leaves.get(path.join('.'));
        if (!leaf) throw new Error(`codegen: '${owner}' has no field '${path.join('.')}'`);
        const macro = offsetMacro(owner, path);
        this.unit.offsets.set(macro, leaf.byteOffset);
        return { addr: `${cName(this.local(base.id))} + ${macro}`, leaf };
    }

    /** `o->pos.x`: a field of a module function's object, as a C lvalue; null for any other place. */
    protected member(p: Place): string | null {
        if (p.p !== 'field' || p.base.p !== 'local') return null;
        const base = this.local(p.base.id);
        return base.type.k === 'struct' ? `${cName(base)}->${p.path.map(cField).join('.')}` : null;
    }

    /** Read a place; the result's C type is `cType(type)`. */
    protected read(p: Place, type: EirType): string {
        if (p.p === 'local') {
            return this.intLocal(p.id) ? `es_i2d(${this.lname(p.id)})` : cName(this.local(p.id));
        }
        const member = this.member(p);
        // A field holding an object is read as the object: its address.
        if (member) return type.k === 'struct' ? `(&${member})` : member;
        const { addr, leaf } = this.address(p.base, p.path);
        // The read's C type follows the ENCODING, and the coercion after it
        // follows the EIR type: a bool byte reads as an int and never as 0.0f.
        const read = `${LOAD[leaf.enc]}(${addr})`;
        return coerce(read, leaf.enc === 'bool8' ? BOOL : F64, type);
    }

    /** An element as its own C type: what a store of a NaN would make of an outside read. */
    protected rawRead(e: Expr & { e: 'index' }): string {
        const src = this.arrayOf(e.arr);
        const y = this.access(e.arr, e.index);
        return y.mode === 'direct' ? `${src.name}[${y.at}]`
            : y.mode === 'int' ? `es_rawk_${src.elem}(${src.name}, ${src.name}_len, ${y.at})`
                : `es_raw_${src.elem}(${src.name}, ${src.name}_len, ${y.at})`;
    }

    /** How an access is indexed: proved inside, by an integer one unsigned compare tests, or tested as a double. */
    protected access(arr: Place, index: Expr): { mode: 'direct' | 'int' | 'checked'; at: string } {
        const ie = this.intExpr(index);
        // Proved inside wherever it runs: no test at all.
        if (this.view?.insideIndex.has(index)) {
            return { mode: 'direct', at: ie ?? `((int64_t)${coerce(this.expr(index), index.type, F64)})` };
        }
        const direct = this.direct(arr, index);
        if (direct) return { mode: 'direct', at: direct };
        // A whole-number index within 2^53: one unsigned compare tests it.
        if (ie) return { mode: 'int', at: ie };
        return { mode: 'checked', at: coerce(this.expr(index), index.type, F64) };
    }

    /** The C index of an access a counted loop's entry test proved inside its array, or null. */
    protected direct(arr: Place, index: Expr): string | null {
        if (arr.p !== 'local') return null;
        for (let f = this.fast.length - 1; f >= 0; f--) {
            const frame = this.fast[f]!;
            if (!frame.arrays.has(arr.id)) continue;
            const form = frame.at.get(index);
            if (!form) continue;
            const { a, c, terms } = form;
            // Within the array, so below 2^32: in uint32_t arithmetic a product that wraps comes back by the sum.
            const [k, unit] = [a === 1 ? frame.k : frame.own ? `${a}LL * ${frame.k}` : `${a}u * ${frame.k}`, frame.own ? 'LL' : 'u'];
            // Each term the entry checked whole and within 2^32.
            const rest = terms.map((t) => ` + ${t.k}${unit} * (${frame.own ? 'int64_t' : 'uint32_t'})${this.termC(t.e)}`).join('');
            return c === 0 && !rest ? (a === 1 ? k : `(${k})`) : c >= 0 || frame.own ? `(${k}${rest} + ${c}${unit})` : `(${k}${rest} - ${-c}${unit})`;
        }
        return null;
    }

    /** A term of a counted loop's index, which the loop does not change: as an integer where it is held as one. */
    protected termC(e: Expr): string {
        return this.intExpr(e) ?? `(int64_t)${coerce(this.expr(e), e.type, F64)}`;
    }

    /** `{ .x = 1.0, .pos = { ... } }` — the fields in the shape's order, nested literals as braces. */
    protected objectFields(e: Expr & { e: 'object' }): { pre: string[]; braces: string } {
        // The values in the order written, as JS takes them; C's braces take them in any.
        const leaves: Expr[] = [];
        const walk = (o: Expr & { e: 'object' }): void => { for (const [, v] of o.fields) if (v.e === 'object') walk(v); else leaves.push(v); };
        walk(e);
        const { pre, vals } = this.ordered(leaves, (c) => c);
        let k = 0;
        const braces = (o: Expr & { e: 'object' }): string =>
            `{ ${o.fields.map(([f, v]) => `.${cField(f)} = ${v.e === 'object' ? braces(v) : vals[k++]!}`).join(', ')} }`;
        return { pre, braces: braces(e) };
    }

    /** A call's arguments in C, in JS's order: an array is its address and its length. */
    protected callParts(e: Expr & { e: 'call' }): { pre: string[]; vals: string[] } {
        // A function that writes nothing lets go of nothing a caller holds: what it is given is borrowed.
        const pure = e.target.k === 'fn' && !this.unit.writers.has(e.target.name);
        return this.ordered(e.args, (c, a) => (a.type.k === 'array' && a.e === 'read'
            ? `${this.arrayOf(a.place).name}, ${this.arrayOf(a.place).name}_len` : c), pure);
    }

    /** A call to a module function, its arguments in JS's order; `out` is where an object it makes goes. */
    protected callOf(e: Expr & { e: 'call' }, out?: string): string {
        const { pre, vals } = this.callParts(e);
        if (out) vals.push(out);
        const name = (e.target as { name: string }).name;
        return seq(pre, this.thrown(`${cFn(name)}(${vals.join(', ')})`, name, e.type));
    }

    /** The array local a place names, with its C name; its length is `<name>_len`. */
    protected arrayOf(p: Place): { name: string; elem: ArrayElem } {
        if (p.p !== 'local') throw new Error('codegen: an array is a local');
        const l = this.local(p.id);
        if (l.type.k !== 'array') throw new Error(`codegen: '${l.name}' is not an array`);
        return { name: cName(l), elem: l.type.elem };
    }
}
