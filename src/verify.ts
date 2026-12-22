// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    verify.ts
 * @brief   Re-prove an EIR system's types, without looking at the TypeScript.
 *
 * @details tsc's types are not sound — structural typing, method bivariance and
 *          `any` all leak through generics — so a pass has to prove, on the IR,
 *          that every value is the type it claims.
 *
 *          It reads only EIR, never the AST. That is the point: re-running the
 *          frontend's own reasoning would agree with the frontend's own bugs,
 *          and the failure this catches is a frontend that lowered something
 *          wrong, not a source file that was outside the subset.
 */
import { crossesToHost } from './host';
import { engine } from './engine';
import { holds, isRef, bodiesOf,
    askedMath, JS_MATH, MATH_FNS, F64, sameType,
    type CompShape, type EirFn, type EirSystem, type EirType, type Expr, type Local, type Place, type Stmt,
    typeName, withNil, mayHold,
    type StructDef,
} from './eir';

export interface VerifyError {
    readonly system: string;
    readonly message: string;
}

class Verifier {
    private readonly byId = new Map<number, Local>();
    /** Row loops entered, so a `continue` can be asked whether it has a target. */
    private loopDepth = 0;
    readonly errors: VerifyError[] = [];

    constructor(
        private readonly sys: EirSystem,
        private readonly comps: ReadonlyMap<string, CompShape>,
        private readonly fns: ReadonlyMap<string, EirFn>,
        /** What a `return` must carry: a function's return type, or null in a system. */
        private readonly returns: EirType | null = null,
        /** A module function's object shapes. */
        private readonly structs: ReadonlyMap<string, StructDef> = new Map(),
    ) {
        for (const l of [...sys.params, ...sys.locals]) {
            if (this.byId.has(l.id)) this.fail(`local %${l.id} ('${l.name}') is declared twice`);
            this.byId.set(l.id, l);
        }
    }

    private fail(message: string): void {
        this.errors.push({ system: this.sys.name, message });
    }

    private local(id: number): Local | null {
        const l = this.byId.get(id);
        if (!l) { this.fail(`local %${id} is used but never declared`); return null; }
        return l;
    }

    /** What a place is rooted in, which is what says whether writing is allowed. */
    private rootType(p: Place): EirType | null {
        return p.p === 'local' ? this.local(p.id)?.type ?? null : this.rootType(p.base);
    }

    /** The type a place reads as, or null when it does not resolve. */
    placeType(p: Place): EirType | null {
        if (p.p === 'local') return this.local(p.id)?.type ?? null;
        const base = this.placeType(p.base);
        if (!base) return null;
        if (base.k === 'struct') {
            let t: EirType = base;
            for (const key of p.path) {
                const def: StructDef | undefined = t.k === 'struct' ? this.structs.get(t.name) : undefined;
                const f: readonly [string, EirType] | undefined = def?.fields.find(([n]) => n === key);
                if (!f) { this.fail(`a ${typeName(base)} has no field '${p.path.join('.')}'`); return null; }
                t = f[1];
            }
            return t;
        }
        if (base.k !== 'comp' && base.k !== 'res') {
            this.fail(`a ${typeName(base)} has no field '${p.path.join('.')}'`);
            return null;
        }
        const shape = this.comps.get(base.name);
        if (!shape) { this.fail(`no declared shape for '${base.name}'`); return null; }
        const f = shape.fields.get(p.path.join('.'));
        if (!f) { this.fail(`'${base.name}' has no field '${p.path.join('.')}'`); return null; }
        return f.type;
    }

    /** An operand arithmetic, a condition or an index takes: a value that may be nothing is read as plain first (`as`). */
    private plain(t: EirType | null, what: string): void {
        if (t?.nil) this.fail(`${what} of a ${typeName(t)}`);
    }

    exprType(e: Expr): EirType | null {
        switch (e.e) {
            case 'nil':
                if (!((e.type.nil ?? 0) & e.which)) this.fail(`${e.which === 1 ? 'undefined' : 'null'} is declared ${typeName(e.type)}`);
                return e.type;
            case 'state':
                if (e.type.k !== 'obj' || e.type.nil || !this.structs.has(e.type.name)) this.fail(`the module's variables declared ${typeName(e.type)}`);
                return e.type;
            case 'needs': case 'as': {
                const t = this.exprType(e.v);
                if (t && !sameType(withNil(t, 0), withNil(e.type, 0))) this.fail(`a ${typeName(t)} taken as a ${typeName(e.type)}`);
                return e.type;
            }
            case 'isnil':
                this.exprType(e.v);
                if (e.type.k !== 'bool' || e.type.nil) this.fail(`isnil declared ${typeName(e.type)}`);
                return e.type;
            case 'nileq': {
                const l = this.exprType(e.l);
                const r = this.exprType(e.r);
                if (l && r && (l.k !== r.k || (l.k !== 'f64' && l.k !== 'bool'))) this.fail(`a ${typeName(l)} compared with a ${typeName(r)}`);
                return e.type;
            }
            case 'seq': {
                this.exprType(e.first);
                const b = this.exprType(e.body);
                if (b && !sameType(b, e.type)) this.fail(`a sequence declared ${typeName(e.type)} is a ${typeName(b)}`);
                return e.type;
            }
            case 'bind': {
                const t = this.exprType(e.v);
                const l = this.local(e.id)?.type;
                if (t && l && !sameType(t, l)) this.fail(`a ${typeName(l)} bound to a ${typeName(t)}`);
                const b = this.exprType(e.body);
                if (b && !sameType(b, e.type)) this.fail(`a bind declared ${typeName(e.type)} is a ${typeName(b)}`);
                return e.type;
            }
            case 'const':
                if ((typeof e.value === 'boolean') !== (e.type.k === 'bool')) {
                    this.fail(`constant ${String(e.value)} is declared ${typeName(e.type)}`);
                }
                return e.type;
            case 'str':
                if (!engine().strings) this.fail(`string ${JSON.stringify(e.value)}, and the engine stores no strings`);
                if (e.type.k !== 'str') this.fail(`string ${JSON.stringify(e.value)} is declared ${typeName(e.type)}`);
                return e.type;
            case 'text':
                if (e.type.k !== 'string') this.fail('a string literal typed otherwise');
                return e.type;
            case 'strop': {
                for (const a of e.args) this.exprType(a);
                return e.type;
            }
            case 'lop': {
                const ts = e.args.map((a) => this.exprType(a));
                // Each op: the array first (but for make), then elements and numbers; and what it gives.
                const SIG: Record<string, [number, number]> = {
                    make: [0, Infinity], get: [2, 2], length: [1, 1], set: [3, 3], setLength: [2, 2], push: [1, Infinity],
                    pop: [1, 1], slice: [1, 3], indexOf: [2, 3], includes: [2, 3], fill: [2, 4], same: [2, 2], holds: [2, 2], at: [2, 2],
                };
                const [lo, hi] = SIG[e.op]!;
                if (e.args.length < lo || e.args.length > hi) this.fail(`list.${e.op} with ${e.args.length} arguments`);
                const list = e.op === 'make' ? e.type : ts[0];
                if (!list || list.k !== 'list') { this.fail(`list.${e.op} on a ${list ? typeName(list) : '?'}`); return e.type; }
                const elem = list.elem;
                if (!mayHold(elem)) this.fail(`an array of ${typeName(elem)}`);
                // What each argument after the array is: an element, the array again, or a number.
                const want = (k: number): EirType => {
                    if (e.op === 'make' || e.op === 'push') return elem;
                    if (e.op === 'same') return list;
                    if (e.op === 'set') return k === 2 ? elem : F64;
                    if (e.op === 'indexOf' || e.op === 'includes' || e.op === 'fill') return k === 1 ? elem : F64;
                    return F64;
                };
                ts.forEach((t, k) => {
                    if (k === 0 && e.op !== 'make') return;
                    if (t && !sameType(t, want(k))) this.fail(`list.${e.op} given a ${typeName(t)} where it takes a ${typeName(want(k))}`);
                });
                const gives: EirType = e.op === 'get' || e.op === 'pop' || e.op === 'at' ? elem
                    : e.op === 'make' || e.op === 'slice' || e.op === 'fill' ? list
                        : e.op === 'set' || e.op === 'setLength' ? { k: 'void' }
                            : e.op === 'includes' || e.op === 'same' || e.op === 'holds' ? { k: 'bool' } : F64;
                // An element read as one that may not be there says so, or is taken as a plain one (undefined a NaN).
                const absent = (e.op === 'get' || e.op === 'pop') && sameType(e.type, withNil(elem, (elem.nil ?? 0) | 1));
                if (!sameType(e.type, gives) && !absent) this.fail(`list.${e.op} declared ${typeName(e.type)}`);
                return e.type;
            }
            case 'absent': return e.type;
            case 'mix': {
                const t = this.exprType(e.v);
                // Of one of fewer types where a test told it so: held alike, it need only have some of them.
                const from = t?.k === 'mix' ? t.of.filter((x) => e.type.k === 'mix' && holds(e.type, x)) : t ? [withNil(t, 0)] : [];
                if (e.type.k !== 'mix' || from.length === 0 || from.some((x) => !holds(e.type as EirType & { k: 'mix' }, x)) || (t?.k === 'mix' && t.open && !e.type.open && e.type.of.some((x) => isRef(x) && x.k !== 'string'))) this.fail(`a ${t ? typeName(t) : '?'} as a ${typeName(e.type)}`);
                return e.type;
            }
            case 'pick': {
                const t = this.exprType(e.v);
                if (t && (t.k !== 'mix' || !holds(t, withNil(e.type, 0)))) this.fail(`a ${typeName(t)} picked as a ${typeName(e.type)}`);
                return e.type;
            }
            case 'is': {
                const t = this.exprType(e.v);
                if (t && t.k !== 'mix') this.fail(`the kind of a ${typeName(t)} asked`);
                return e.type;
            }
            case 'mop': {
                for (const t of e.args.map((a) => this.exprType(a))) if (t && t.k !== 'mix') this.fail(`mix.${e.op} of a ${typeName(t)}`);
                return e.type;
            }
            case 'cast': {
                const t = this.exprType(e.v);
                if (t && (t.k !== 'obj' || e.type.k !== 'obj' || t.nil || e.type.nil)) this.fail(`a ${typeName(t)} cast to ${typeName(e.type)}`);
                return e.type;
            }
            case 'host': {
                for (const a of e.args) { const t = this.exprType(a); if (t && !crossesToHost(t)) this.fail(`a ${typeName(t)} handed to JS`); }
                if (e.type.k !== 'void' && !crossesToHost(e.type)) this.fail(`a ${typeName(e.type)} taken from JS`);
                return e.type;
            }
            case 'view': {
                const t = this.exprType(e.v);
                if (t && (t.k !== 'buf' || t.nil || e.type.k !== 'array' || t.elem !== e.type.elem)) this.fail(`a view of a ${typeName(t)} declared ${typeName(e.type)}`);
                return e.type;
            }
            case 'bop': {
                const ts = e.args.map((a) => this.exprType(a));
                const buf = e.op === 'make' || e.op === 'copy' ? e.type : ts[0];
                if (!buf || buf.k !== 'buf' || (buf.nil && e.op !== 'same')) { this.fail(`buf.${e.op} on a ${buf ? typeName(buf) : '?'}`); return e.type; }
                const from = e.op === 'copy' ? 0 : e.op === 'setAll' ? 1 : -1;
                ts.forEach((t, k) => {
                    if (!t) return;
                    const ok = k === from ? t.k === 'buf' || (t.k === 'list' && t.elem.k === 'f64') : e.op === 'same' || (k === 0 && e.op !== 'make') ? t.k === 'buf' : t.k === 'f64';
                    if (!ok || (t.nil && e.op !== 'same')) this.fail(`buf.${e.op} given a ${typeName(t)}`);
                });
                const [lo, hi] = { make: [1, 1], copy: [1, 1], get: [2, 2], set: [3, 3], length: [1, 1], setAll: [3, 3], fill: [2, 4], slice: [1, 3], subarray: [1, 3], same: [2, 2] }[e.op] as [number, number];
                if (e.args.length < lo || e.args.length > hi) this.fail(`buf.${e.op} with ${e.args.length} arguments`);
                const gives: EirType = e.op === 'length' || e.op === 'get' ? F64 : e.op === 'set' || e.op === 'setAll' ? { k: 'void' } : e.op === 'same' ? { k: 'bool' } : buf;
                if (!sameType(withNil(e.type, 0), gives) || (e.type.nil && e.op !== 'get')) this.fail(`buf.${e.op} declared ${typeName(e.type)}`);
                return e.type;
            }
            case 'cop': {
                const ts = e.args.map((a) => this.exprType(a));
                const coll = e.op === 'make' ? e.type : ts[0];
                if (!coll || (coll.k !== 'set' && coll.k !== 'map')) { this.fail(`coll.${e.op} on a ${coll ? typeName(coll) : '?'}`); return e.type; }
                const map = coll.k === 'map';
                if (!mayHold(coll.key)) this.fail(`a collection keyed by ${typeName(coll.key)}`);
                if (map && !mayHold(coll.value)) this.fail(`a Map of ${typeName(coll.value)}`);
                if ((e.op === 'add' && map) || ((e.op === 'set' || e.op === 'get' || e.op === 'valueAt') && !map)) this.fail(`coll.${e.op} on a ${typeName(coll)}`);
                // The collection, then a key (a number key may be given an entity, a number in JS), then a map's value.
                const key = (t: EirType | null): boolean => !t || sameType(t, coll.key) || (coll.key.k === 'f64' && t.k === 'entity');
                const ARITY: Record<string, number> = {
                    make: 0, has: 2, add: 2, set: 3, get: 2, delete: 2, clear: 1, size: 1, slots: 1, liveAt: 2, keyAt: 2, valueAt: 2, copy: 1,
                };
                if (e.args.length !== ARITY[e.op]) this.fail(`coll.${e.op} with ${e.args.length} arguments`);
                const keyed = e.op === 'has' || e.op === 'add' || e.op === 'set' || e.op === 'get' || e.op === 'delete';
                if (keyed && !key(ts[1] ?? null)) this.fail(`coll.${e.op} given a ${typeName(ts[1]!)} key where it takes a ${typeName(coll.key)}`);
                if ((e.op === 'liveAt' || e.op === 'keyAt' || e.op === 'valueAt') && ts[1] && ts[1].k !== 'f64') this.fail(`coll.${e.op} at a ${typeName(ts[1])}`);
                if (e.op === 'set' && map && ts[2] && !sameType(ts[2], coll.value)) this.fail(`coll.set given a ${typeName(ts[2])} where the Map holds ${typeName(coll.value)}`);
                const gives: EirType = e.op === 'make' || e.op === 'copy' ? coll
                    : e.op === 'get' ? withNil((coll as { value: EirType }).value, ((coll as { value: EirType }).value.nil ?? 0) | 1)
                    : e.op === 'valueAt' ? (coll as { value: EirType }).value
                        : e.op === 'keyAt' ? coll.key
                            : e.op === 'has' || e.op === 'delete' || e.op === 'liveAt' ? { k: 'bool' }
                                : e.op === 'size' || e.op === 'slots' ? F64 : { k: 'void' };
                if (!sameType(e.type, gives)) this.fail(`coll.${e.op} declared ${typeName(e.type)}`);
                return e.type;
            }
            case 'oop': {
                const ts = e.args.map((a) => this.exprType(a));
                const o = ts[0];
                if (!o || o.k !== 'obj') { this.fail(`a field of a ${o ? typeName(o) : '?'}`); return e.type; }
                if (e.op === 'same') {
                    if (e.args.length !== 2 || !ts[1] || !sameType(withNil(ts[1], 0), withNil(o, 0))) this.fail('same() of two objects of different shapes');
                    if (e.type.k !== 'bool') this.fail(`same() declared ${typeName(e.type)}`);
                    return e.type;
                }
                const field = this.structs.get(o.name)?.fields.find(([n]) => n === e.field);
                if (!field) { this.fail(`${o.name} has no field '${e.field}'`); return e.type; }
                if (e.op === 'get') {
                    if (e.args.length !== 1 || !sameType(e.type, field[1])) this.fail(`${o.name}.${e.field} read as a ${typeName(e.type)}`);
                } else if (e.args.length !== 2 || !ts[1] || !sameType(ts[1], field[1]) || e.type.k !== 'void') {
                    this.fail(`${o.name}.${e.field} written a ${ts[1] ? typeName(ts[1]) : '?'}`);
                }
                return e.type;
            }
            case 'object': {
                for (const [, v] of e.fields) this.exprType(v);
                if (e.type.k !== 'struct' && e.type.k !== 'obj') this.fail(`an object literal typed ${typeName(e.type)}`);
                return e.type;
            }
            case 'index': case 'len': {
                const arr = this.placeType(e.arr);
                if (arr && arr.k !== 'array') this.fail(`${e.e === 'len' ? '.length' : 'an index'} of a ${typeName(arr)}`);
                if (e.e === 'index') {
                    const i = this.exprType(e.index);
                    if (i && i.k !== 'f64') this.fail(`an array indexed by a ${typeName(i)}`);
                }
                if (e.type.k !== 'f64') this.fail(`an array read declared ${typeName(e.type)}`);
                return e.type;
            }
            case 'read': {
                const t = this.placeType(e.place);
                if (t && (t.k !== e.type.k || (t.nil ?? 0) !== (e.type.nil ?? 0))) {
                    this.fail(`a read declared ${typeName(e.type)} resolves to ${typeName(t)}`);
                }
                return t;
            }
            case 'svc': {
                const base = this.placeType(e.base);
                if (base && base.k !== 'res') {
                    this.fail(`'${e.method}(…)' called on a ${typeName(base)}`);
                    return null;
                }
                // Re-asked of the shape rather than trusted from the frontend:
                // an undeclared method has no bit, and reading a bit that was
                // never mirrored answers zero instead of failing.
                if (base && !engine().resources.methodBit(base.name, e.method, e.key)) {
                    this.fail(`'${base.name}.${e.method}(${JSON.stringify(e.key)})' is not a declared service question`);
                }
                if (e.type.k !== 'bool') this.fail(`'${e.method}(…)' is declared ${typeName(e.type)}, not bool`);
                return e.type;
            }
            case 'neg': {
                const t = this.exprType(e.v);
                this.plain(t, 'negation');
                if (t && t.k !== 'f64') this.fail(`negation of a ${typeName(t)}`);
                return t;
            }
            case 'not': {
                const t = this.exprType(e.v);
                this.plain(t, 'the negation');
                if (t && t.k !== 'bool') this.fail(`'!' applied to a ${typeName(t)}`);
                return e.type;
            }
            case 'logic': {
                for (const t of [this.exprType(e.l), this.exprType(e.r)]) {
                    this.plain(t, `operator '${e.op}'`);
                    if (t && t.k !== 'bool') this.fail(`operator '${e.op}' applied to a ${typeName(t)}`);
                }
                return e.type;
            }
            case 'bin': {
                const l = this.exprType(e.l);
                const r = this.exprType(e.r);
                // A string is compared with a literal and nothing else: ids of
                // two fields agree only while both hold strings (see engine.ts).
                if (l?.k === 'str' || r?.k === 'str') {
                    if (e.op !== '==' && e.op !== '!=') this.fail(`operator '${e.op}' applied to a string`);
                    else if (l?.k !== r?.k) this.fail(`a string compared with a ${typeName(l?.k === 'str' ? r! : l!)}`);
                    else if (e.l.e !== 'str' && e.r.e !== 'str') this.fail('two strings compared where neither is a literal');
                    return e.type;
                }
                for (const t of [l, r]) {
                    this.plain(t, `operator '${e.op}'`);
                    if (t && t.k !== 'f64') this.fail(`operator '${e.op}' applied to a ${typeName(t)}`);
                }
                return e.type;
            }
            case 'select': {
                const c = this.exprType(e.cond);
                if (c && c.k !== 'bool') this.fail(`a ternary condition is a ${typeName(c)}`);
                const t = this.exprType(e.then);
                const f = this.exprType(e.otherwise);
                if (t && f && t.k !== f.k) this.fail(`ternary arms are ${typeName(t)} and ${typeName(f)}`);
                return e.type;
            }
            case 'call': {
                if (e.target.k === 'math') {
                    const asked = askedMath(e.target.fn);
                    const takes = asked ? JS_MATH[asked] as number | undefined : (MATH_FNS as Record<string, number | undefined>)[e.target.fn];
                    const arity = takes === -1 ? e.args.length : takes;
                    if (arity === undefined) this.fail(`'${e.target.fn}' is not an intrinsic`);
                    else if (arity !== e.args.length) {
                        this.fail(`${e.target.fn} called with ${e.args.length} argument(s), not ${arity}`);
                    }
                    for (const a of e.args) {
                        const t = this.exprType(a);
                        if (t && t.k !== 'f64') this.fail(`${e.target.fn} applied to a ${typeName(t)}`);
                    }
                    return e.type;
                }
                const def = this.fns.get(e.target.name);
                if (!def) { this.fail(`no function '${e.target.name}'`); return e.type; }
                if (def.params.length !== e.args.length) {
                    this.fail(`${def.name} called with ${e.args.length} argument(s), not ${def.params.length}`);
                }
                e.args.forEach((a, i) => {
                    const t = this.exprType(a);
                    const want = def.params[i]?.type;
                    if (t && want && t.k !== want.k) {
                        this.fail(`${def.name} argument ${i} is ${typeName(t)}, not ${typeName(want)}`);
                    }
                });
                if (def.ret.k !== e.type.k) this.fail(`${def.name} returns ${typeName(def.ret)}, read as ${typeName(e.type)}`);
                return e.type;
            }
        }
    }

    stmt(s: Stmt): void {
        switch (s.s) {
            // A jump out of a row loop that is not in one has no target: C would
            // take it to whatever encloses the emitted code instead.
            case 'continue': case 'break':
                if (this.loopDepth === 0) this.fail(`'${s.s}' outside a loop`);
                break;
            case 'return': {
                if (!this.returns) {
                    if (s.value !== null) this.fail('a system statement returns a value');
                    break;
                }
                const t = s.value ? this.exprType(s.value) : null;
                if (this.returns.k === 'void') {
                    if (s.value) this.fail('a function that returns nothing returns a value');
                    break;
                }
                if (!s.value) this.fail(`a return with no value where ${typeName(this.returns)} is declared`);
                else if (t && !sameType(t, this.returns)) this.fail(`returns a ${typeName(t)} where ${typeName(this.returns)} is declared`);
                break;
            }
            case 'random': {
                if (!engine().random) this.fail('Math.random, and the engine gives no random state');
                const local = this.local(s.id)?.type;
                if (local && local.k !== 'f64') this.fail(`a random draw bound to a ${typeName(local)}`);
                const state = this.placeType(s.state);
                if (state && state.k !== 'f64') this.fail(`random state is a ${typeName(state)}`);
                const root = this.rootType(s.state);
                if (root && (root.k !== 'res' || !root.mut || root.name !== engine().random?.resource)) {
                    this.fail('random state must be the engine\'s writable random resource');
                }
                break;
            }
            case 'let': {
                const declared = this.local(s.id)?.type;
                const actual = this.exprType(s.value);
                if (declared && actual && !sameType(declared, actual)) {
                    this.fail(`'${this.byId.get(s.id)?.name}' is ${typeName(declared)} but is bound to ${typeName(actual)}`);
                }
                break;
            }
            case 'do': {
                if (s.value.e !== 'call' && s.value.e !== 'lop' && s.value.e !== 'cop' && s.value.e !== 'bop' && s.value.e !== 'host' && !(s.value.e === 'oop' && s.value.op === 'set')) this.fail('only a call, an array or collection operation or a field written is made for what it does');
                this.exprType(s.value);
                break;
            }
            case 'store': {
                const arr = this.placeType(s.arr);
                if (arr && arr.k !== 'array') this.fail(`an element stored into a ${typeName(arr)}`);
                for (const [what, x] of [['index', s.index], ['value', s.value]] as const) {
                    const t = this.exprType(x);
                    if (t && t.k !== 'f64') this.fail(`an array store whose ${what} is a ${typeName(t)}`);
                }
                break;
            }
            case 'assign': {
                const target = this.placeType(s.target);
                const value = this.exprType(s.value);
                if (target && value && !sameType(target, value)) {
                    this.fail(`assigning ${typeName(value)} into a ${typeName(target)}`);
                }
                // Into a field, only a literal: a copied id would be one the
                // engine may drop while this field still holds it.
                if (target?.k === 'str' && s.target.p === 'field' && !literalString(s.value)) {
                    this.fail('a string field is assigned something other than a literal');
                }
                // The read-only half of ResMut, proved on the IR: a host writes
                // a resource block back only when the declaration asked for it,
                // so a write through `Res` would be dropped rather than refused.
                const root = this.rootType(s.target);
                if (root && root.k === 'res' && !root.mut) {
                    this.fail(`'${root.name}' is written but the system declared Res, not ResMut`);
                }
                break;
            }
            case 'emit': {
                const ch = this.placeType(s.channel);
                if (ch && ch.k !== 'channel') { this.fail(`emit to a ${typeName(ch)}`); break; }
                if (ch?.channel === 'event') {
                    // One argument per declared field, in declaration order —
                    // re-derived from the shape rather than trusted, because a
                    // short record would leave the host reading the next one.
                    const shape = this.comps.get(ch.name);
                    if (s.record !== 'send') this.fail(`'${s.record}' is not a record an event writer emits`);
                    else if (!shape) this.fail(`event '${ch.name}' has no declared payload`);
                    else if (s.args.length !== shape.fields.size) {
                        this.fail(`send to '${ch.name}' carries ${s.args.length} field(s), not ${shape.fields.size}`);
                    } else {
                        [...shape.fields.values()].forEach((f, i) => {
                            const t = this.exprType(s.args[i]!);
                            if (t && t.k !== f.type.k) {
                                this.fail(`send to '${ch.name}' field ${i} is ${typeName(t)}, not ${typeName(f.type)}`);
                            }
                        });
                    }
                    break;
                }
                if (s.record === 'despawn') {
                    const t = s.args[0] ? this.exprType(s.args[0]) : null;
                    if (s.args.length !== 1) this.fail(`despawn takes 1 argument, not ${s.args.length}`);
                    else if (t && t.k !== 'entity') this.fail(`despawn applied to a ${typeName(t)}`);
                } else {
                    this.fail(`'${s.record}' is not a record the verifier knows`);
                }
                break;
            }
            case 'if': {
                const c = this.exprType(s.cond);
                if (c && c.k !== 'bool') this.fail(`if condition is a ${typeName(c)}`);
                for (const b of [...s.then, ...s.otherwise]) this.stmt(b);
                break;
            }
            case 'while': {
                const c = this.exprType(s.cond);
                if (c && c.k !== 'bool') this.fail(`while condition is a ${typeName(c)}`);
                this.loopDepth++;
                for (const b of s.body) this.stmt(b);
                this.loopDepth--;
                break;
            }
            case 'throw': {
                const t = this.exprType(s.value);
                if (t && (t.k !== 'mix' || t.nil !== 3)) this.fail(`a ${typeName(t)} thrown`);
                break;
            }
            case 'try': {
                const l = s.caught === null ? null : this.local(s.caught);
                if (l && (l.type.k !== 'mix' || l.type.nil !== 3)) this.fail(`'${l.name}', a ${typeName(l.type)}, given what was thrown`);
                for (const b of [...s.body, ...s.handler]) this.stmt(b);
                break;
            }
            case 'block':
                this.blocks.push(s.id);
                for (const b of s.body) this.stmt(b);
                this.blocks.pop();
                break;
            case 'leave': if (!this.blocks.includes(s.block)) this.fail(`leaves block ${s.block}, which it is not in`); break;
            case 'rowLoop': {
                const q = this.placeType(s.query);
                if (!q) break;
                // An event reader yields one payload per step, bound like a
                // component so the body reads its fields the same way.
                if (q.k === 'events') {
                    if (s.binds.length !== 1 || s.entity !== null) {
                        this.fail('an event loop binds exactly one payload and no entity');
                        break;
                    }
                    const l = this.local(s.binds[0]!);
                    if (l && (l.type.k !== 'comp' || l.type.name !== q.name)) {
                        this.fail(`event loop binds '${l.name}' as ${typeName(l.type)} for '${q.name}'`);
                    }
                    this.loopDepth++;
                    for (const b of s.body) this.stmt(b);
                    this.loopDepth--;
                    break;
                }
                if (q.k !== 'query') { this.fail(`rowLoop over a ${typeName(q)}`); break; }
                if (q.args.length !== s.binds.length) {
                    this.fail(`rowLoop binds ${s.binds.length} components for a query of ${q.args.length}`);
                }
                s.binds.forEach((id, i) => {
                    const l = this.local(id);
                    const want = q.args[i];
                    if (!l || !want) return;
                    if (l.type.k !== 'comp' || l.type.name !== want.comp) {
                        this.fail(`row binds '${l.name}' as ${typeName(l.type)} for component '${want.comp}'`);
                    }
                    // A component the query did not ask to write must not be a
                    // target — the read-only half of Mut, proved here rather than
                    // trusted from the source.
                    if (!want.mut && this.writesTo(s.body, id)) {
                        this.fail(`'${l.name}' is written but the query asks for '${want.comp}' without Mut`);
                    }
                });
                if (s.entity !== null) {
                    const l = this.local(s.entity);
                    if (l && l.type.k !== 'entity') this.fail(`row entity bound as ${typeName(l.type)}`);
                }
                this.loopDepth++;
                for (const b of s.body) this.stmt(b);
                this.loopDepth--;
                break;
            }
        }
    }

    private readonly blocks: number[] = [];

    private writesTo(body: readonly Stmt[], id: number): boolean {
        const rootOf = (p: Place): number => (p.p === 'local' ? p.id : rootOf(p.base));
        for (const s of body) {
            if (s.s === 'assign' && rootOf(s.target) === id) return true;
            if (bodiesOf(s).some((b) => this.writesTo(b, id))) return true;
        }
        return false;
    }
}

/** A literal, or a choice between literals: what may be stored in a string field. */
function literalString(e: Expr): boolean {
    if (e.e === 'str') return true;
    return e.e === 'select' && literalString(e.then) && literalString(e.otherwise);
}

/** Every type claim in `sys`, re-proved. An empty array means it holds. */
export function verifySystem(
    sys: EirSystem,
    comps: ReadonlyMap<string, CompShape>,
    fns: ReadonlyMap<string, EirFn> = new Map(),
    /** The program's object shapes (`EirModule.structs`): a system body holds objects as a function does. */
    structs: ReadonlyMap<string, StructDef> = new Map(),
): VerifyError[] {
    const v = new Verifier(sys, comps, fns, undefined, structs);
    for (const s of sys.body) v.stmt(s);
    return v.errors;
}

/**
 * Every type claim in a module function, re-proved: its returns carry its
 * declared type, and its parameters are values, not world references.
 */
export function verifyFn(
    fn: EirFn,
    fns: ReadonlyMap<string, EirFn>,
    structs: ReadonlyMap<string, StructDef> = new Map(),
): VerifyError[] {
    const v = new Verifier({ name: fn.name, params: fn.params, locals: fn.locals, body: fn.body }, new Map(), fns, fn.ret, structs);
    for (const p of fn.params) {
        if (p.type.k !== 'f64' && p.type.k !== 'bool' && p.type.k !== 'array' && p.type.k !== 'struct' && p.type.k !== 'string' && p.type.k !== 'list' && p.type.k !== 'obj'
            && p.type.k !== 'set' && p.type.k !== 'map' && p.type.k !== 'buf' && p.type.k !== 'mix') v.errors.push({ system: fn.name, message: `parameter '${p.name}' is a ${typeName(p.type)}` });
    }
    for (const s of fn.body) v.stmt(s);
    return v.errors;
}
