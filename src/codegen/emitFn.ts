// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    codegen/emitFn.ts
 * @brief   Expressions and statements, and a module function: what every emitter writes.
 */
import { engine } from '../engine';
import { borrowedLocals, writtenParams } from '../ownership';
import { planLocals, type Repr as NumRepr } from '../reprs';
import type { FnFacts } from '../facts';
import { num } from '../runtime';
import { BOOL, F64, type EirFn, type Expr, type Local, type Stmt } from '../eir';
import { cName, coerce, cType, decl, isRef, mathC, refFns, STORE, structC, test, WRAPS, zeroOf, fnSignature, STATE_C } from './ctypes';
import { readsOf, storedObjects } from './walk';
import { seq } from './emitState';
import { LoopEmitter } from './emitLoops';

/** The emitter of a module function: one per function, its text the function's C. */
export class FnEmitter extends LoopEmitter {
    /** An integer, a length among them: the double its header answers was one, which C sees through the cast. */
    protected override intC(e: Expr, r: NumRepr): string {
        if (e.e === 'strop' && e.op === 'charCodeAt') {
            // Inside (reprs.ts): the unit as it is.
            const { pre, s, ptr } = this.cut({ ...e, args: [e.args[0]!] });
            return seq(pre, `((int32_t)${ptr ? `(${ptr})->` : `(${s}).`}u[${this.intExpr(e.args[1]!) ?? `(int64_t)${coerce(this.expr(e.args[1]!), F64, F64)}`}])`);
        }
        const length = e.e === 'strop' ? this.strValue(e) : e.e === 'lop' ? this.listValue(e) : e.e === 'bop' ? this.bufValue(e) : null;
        return length === null ? super.intC(e, r) : `((int64_t)${length})`;
    }

    /** An expression, parenthesised so composition never needs precedence rules. */
    expr(e: Expr): string {
        const r = this.reprs.of(e);
        if (r !== 'f64') return this.intToDouble(e, r);
        // A string value is borrowed for the statement; an operation on one answers a number or a boolean.
        if (isRef(e.type)) return this.strBorrow(e);
        if (e.e === 'strop') return this.strValue(e);
        if (e.e === 'lop') return this.listValue(e);
        if (e.e === 'cop') return this.collValue(e);
        if (e.e === 'oop') return this.objValue(e);
        if (e.e === 'bop') return this.bufValue(e);
        switch (e.e) {
            case 'const':
                return typeof e.value === 'boolean' ? (e.value ? '1' : '0') : num(e.value);
            case 'str': {
                // The id, as a constant: the engine registers the literal under
                // it before the module runs (see CModule.strings).
                const strings = engine().strings;
                if (!strings) throw new Error('codegen: a string literal, and the engine stores no strings');
                return num(strings.id(e.value));
            }
            case 'read':
                return this.read(e.place, e.type);
            case 'index': {
                const a = this.arrayOf(e.arr);
                const x = this.access(e.arr, e.index);
                // Outside, undefined itself rather than the NaN arithmetic makes of it.
                if (e.type.nil && x.mode !== 'direct') {
                    const i = this.temp('i');
                    this.decls.push(`double ${i} = 0;`);
                    return `(${i} = ${coerce(this.expr(e.index), e.index.type, F64)}, es_at(${i}, ${a.name}_len) ? es_lx_${a.elem}(${a.name}, (uint32_t)${i}) : ES_NUM_UNDEF)`;
                }
                if (x.mode === 'direct') return `es_lx_${a.elem}(${a.name}, ${x.at})`;
                if (x.mode === 'int') return `es_ldk_${a.elem}(${a.name}, ${a.name}_len, ${x.at})`;
                return `es_ld_${a.elem}(${a.name}, ${a.name}_len, ${coerce(this.expr(e.index), e.index.type, F64)})`;
            }
            case 'len':
                return `es_i2d(${this.arrayOf(e.arr).name}_len)`;
            case 'object':
            {
                const { pre, braces } = this.objectFields(e);
                return seq(pre, `((${structC((e.type as { name: string }).name)})${braces})`);
            }
            case 'text':
                throw new Error('codegen: a string literal outside strBorrow');
            case 'svc': {
                const at = e.base.p === 'local'
                    ? engine().resources.methodBit(this.owners.get(e.base.id) ?? '', e.method, e.key) : null;
                if (!at) throw new Error(`codegen: '${e.method}' is not a declared service question`);
                if (e.base.p !== 'local') throw new Error('codegen: a service receiver must be a local');
                return `es_bit(${cName(this.local(e.base.id))} + ${at.offset}u, ${at.bit}u)`;
            }
            case 'nil': return this.nothing(e);
            case 'seq': return `((void)${this.expr(e.first)}, ${this.expr(e.body)})`;
            case 'view': throw new Error('codegen: a view that is no local\'s value nor a call\'s argument');
            case 'cast': return `((${cType(e.type)})${this.expr(e.v)})`;
            case 'host': throw new Error('codegen: something asked of JS outside a function of its own');
            case 'pick': return this.picked(e, this.strBorrow(e.v));
            case 'is': return this.kindOf(e);
            case 'mop': return this.mixValue(e);
            case 'mix': throw new Error('codegen: a value of one of several types outside strBorrow');
            case 'absent': return this.nothing({ e: 'nil', which: 1, type: e.type });
            case 'state': return `(&${STATE_C})`;
            case 'needs': return this.needed(e, this.expr(e.v));
            case 'as': return this.retyped(e);
            case 'isnil': return this.isNil(e);
            case 'nileq': {
                const { pre, vals: [l, r] } = this.ordered([e.l, e.r], (c) => c);
                return seq(pre, e.l.type.k === 'bool' ? `(${l} == ${r})` : `es_num_same(${l}, ${r})`);
            }
            case 'bind': return this.bound(e, () => this.expr(e.body));
            case 'neg':
                return `(-${coerce(this.expr(e.v), e.v.type, F64)})`;
            case 'not':
                return `(!${coerce(this.expr(e.v), e.v.type, BOOL)})`;
            case 'logic':
                return `(${coerce(this.expr(e.l), e.l.type, BOOL)} ${e.op} `
                    + `${coerce(this.expr(e.r), e.r.type, BOOL)})`;
            case 'select':
                return `(${coerce(this.expr(e.cond), e.cond.type, BOOL)} ? `
                    + `${coerce(this.expr(e.then), e.then.type, e.type)} : `
                    + `${coerce(this.expr(e.otherwise), e.otherwise.type, e.type)})`;
            case 'bin': {
                if (this.writes(e.l) || this.writes(e.r)) {
                    const { pre, vals: [l, r] } = this.ordered([e.l, e.r], (c, x) => coerce(c, x.type, F64));
                    return seq(pre, e.op === '%' ? `es_rem(${l}, ${r})` : `(${l} ${e.op} ${r})`);
                }
                if (['<', '<=', '>', '>=', '==', '!='].includes(e.op)) {
                    const il = this.intExpr(e.l);
                    const ir = il ? this.intExpr(e.r) : null;
                    // A whole number compared with itself is a constant; C warns of it as written.
                    // Still read, or a local only it reads is set and never used.
                    if (il && ir && il === ir) return `((void)${il}, ${['==', '<=', '>='].includes(e.op) ? '1' : '0'})`;
                    if (il && ir) return `(${il} ${e.op} ${ir})`;
                }
                const l = coerce(this.expr(e.l), e.l.type, F64);
                const r = coerce(this.expr(e.r), e.r.type, F64);
                // `%` is a call because C's % is integer-only; JS's is fmod.
                if (e.op === '%') return `es_rem(${l}, ${r})`;
                return `(${l} ${e.op} ${r})`;
            }
            case 'call': {
                if (e.target.k === 'math') {
                    const { pre, vals } = this.ordered(e.args, (c, a) => coerce(c, a.type, F64));
                    return seq(pre, `${mathC(e.target.fn, e.args.length)}(${vals.join(', ')})`);
                }
                // The frontend matched each argument's type to its parameter's,
                // so a boolean goes over as the int it is and not as a double,
                // and an array as its address and its length.
                return this.callOf(e);
            }
        }
    }

    stmts(list: readonly Stmt[], indent: number): void {
        for (const s of list) this.stmt(s, indent);
    }

    protected stmt(s: Stmt, indent: number): void {
        const landing = this.landings?.get(s);
        if (landing) this.line(indent, `${landing}:;`);
        this.scoped(indent, () => this.stmtBody(s, indent));
        const after = this.landingsAfter?.get(s);
        if (after) this.line(indent, `${after}:;`);
    }

    protected stmtBody(s: Stmt, indent: number): void {
        switch (s.s) {
            case 'let': {
                const l = this.local(s.id);
                if (s.value.e === 'view') {
                    const v = this.strBorrow(s.value.v);
                    this.line(indent, `${cName(l)} = (${cType(l.type)})(${v})->data; ${cName(l)}_len = (${v})->len;`);
                    break;
                }
                if (this.rawOf(l.id) !== undefined && s.value.e === 'index') {
                    this.line(indent, `${cName(l)} = ${this.rawRead(s.value)};`);
                    break;
                }
                if (l.type.k === 'struct' && (s.value.e === 'object' || s.value.e === 'call')) {
                    // A new object lives in this function's own storage for it.
                    const store = `${cName(l)}_st`;
                    if (s.value.e === 'object') this.line(indent, `${store} = ${this.expr(s.value)};`);
                    else this.line(indent, `${this.callOf(s.value, `&${store}`)};`);
                    this.line(indent, `${cName(l)} = &${store};`);
                    break;
                }
                this.writeLocal(l, s.value, s, indent);
                break;
            }
            case 'random': {
                if (s.state.p !== 'field') throw new Error('codegen: random state must be a resource field');
                const { addr } = this.address(s.state.base, s.state.path);
                this.line(indent, `${cName(this.local(s.id))} = es_random(${addr});`);
                break;
            }
            case 'return':
                // A system leaves by its one exit, which lets go of its locals and hands over its records.
                if (this.exitLabel) {
                    this.releaseTemps(indent);
                    this.line(indent, `goto ${this.exitLabel};`);
                    break;
                }
                if (s.value?.type.k === 'struct') {
                    // Into the caller's storage: the object is new, so the copy is it.
                    if (s.value.e === 'call') {
                        this.line(indent, `${this.callOf(s.value, 'es_out')};`);
                    } else if (s.value.e === 'object') {
                        this.line(indent, `*es_out = ${this.expr(s.value)};`);
                    } else {
                        this.line(indent, `*es_out = *${this.expr(s.value)};`);
                    }
                    this.line(indent, 'return;');
                    break;
                }
                // The answer first (the strings it makes are made by now), then every string this function holds let go.
                // `return s + x`: what this function holds of s is its last, so s may be added to where it is.
                let ends: Local | undefined;
                const rest = s.value?.type.k !== 'string' ? null : this.added(s.value, (x) => {
                    ends = x.e === 'read' && x.place.p === 'local' ? this.refLocals.find((l) => l.id === (x.place as { id: number }).id) : undefined;
                    return ends !== undefined;
                });
                const value = !s.value ? null : rest ? `({ es_str *es_r = ${this.appended(cName(ends!), rest)}; ${cName(ends!)} = NULL; es_r; })`
                    : isRef(s.value.type) ? this.strOwned(s.value) : this.expr(s.value);
                if (this.refLocals.length > 0 || this.temps.length > 0) {
                    const r = this.temp('r');
                    if (s.value) this.line(indent, `${decl(cType(s.value.type), r)} = ${value};`);
                    this.releaseTemps(indent);
                    for (const l of this.refLocals) this.line(indent, `${refFns(l.type).release}(${cName(l)});`);
                    this.line(indent, s.value ? `return ${r};` : 'return;');
                    break;
                }
                this.line(indent, value !== null ? `return ${value};` : 'return;');
                break;
            // A row loop IS the C for-loop, so these need no translation.
            case 'continue': this.line(indent, 'continue;'); break;
            case 'break': this.line(indent, 'break;'); break;
            case 'assign': {
                const counted = s.target.p === 'local' ? this.fast.find((f) => f.v === (s.target as { id: number }).id) : undefined;
                if (counted) {
                    // The loop's step: a uint32_t index beside the counter moves with it.
                    this.writeLocal(this.local(counted.v), s.value, s, indent);
                    if (!counted.own) this.line(indent, `${counted.k}++;`);
                    break;
                }
                if (s.target.p === 'local') {
                    const l = this.local(s.target.id);
                    if (this.rawOf(l.id) !== undefined && s.value.e === 'index') {
                        this.line(indent, `${cName(l)} = ${this.rawRead(s.value)};`);
                        break;
                    }
                    this.writeLocal(l, s.value, s, indent);
                    break;
                }
                const member = this.member(s.target);
                if (member) {
                    this.line(indent, `${member} = ${this.expr(s.value)};`);
                    break;
                }
                const { addr, leaf } = this.address(s.target.base, s.target.path);
                const want = leaf.enc === 'bool8' ? BOOL : F64;
                this.line(indent,
                    `${STORE[leaf.enc]}(${addr}, ${coerce(this.expr(s.value), s.value.type, want)});`);
                break;
            }
            case 'do':
                if (isRef(s.value.type)) this.line(indent, `${refFns(s.value.type).release}(${this.strOwned(s.value)});`);
                else this.line(indent, s.value.type.k === 'void' ? `${this.expr(s.value)};` : `(void)${this.expr(s.value)};`);
                break;
            case 'store': {
                const a = this.arrayOf(s.arr);
                const v = s.value;
                // JS takes the index before the value: `a[g()] = f()` calls g first, and `a[xs.push(0)] = xs.length`
                // reads the length the push left. C orders neither a call's arguments nor `=`'s sides: where either
                // writes memory, the ordered form below, whatever the index is.
                if (this.writes(s.index) || this.writes(v)) {
                    const { pre, vals: [at, val] } = this.ordered([s.index, v], (c, e) => coerce(c, e.type, F64));
                    this.line(indent, `${seq(pre, `es_st_${a.elem}(${a.name}, ${a.name}_len, ${at}, ${val})`)};`);
                    break;
                }
                const x = this.access(s.arr, s.index);
                // An element copied between arrays of one type goes over as it is
                // stored: converting it to a double and back gives the same bits.
                const movedFrom = v.e === 'read' && v.place.p === 'local' ? this.rawOf(v.place.id) : undefined;
                // An integer stored to an integer array that wraps takes its low bits, with no double between.
                const wraps = WRAPS.has(a.elem) && this.reprs.int(v) !== null;
                if ((v.e === 'index' && this.arrayOf(v.arr).elem === a.elem) || movedFrom === a.elem || wraps) {
                    {
                        const raw = wraps && !(v.e === 'index' && this.arrayOf(v.arr).elem === a.elem) && movedFrom !== a.elem
                            ? `es_wrap_${a.elem}(${this.u32(v)})`
                            : v.e === 'index' ? this.rawRead(v) : cName(this.local((v as { place: { id: number } }).place.id));
                        this.line(indent, x.mode === 'direct' ? `${a.name}[${x.at}] = ${raw};`
                            : x.mode === 'int' ? `es_wrawk_${a.elem}(${a.name}, ${a.name}_len, ${x.at}, ${raw});`
                                : `es_wraw_${a.elem}(${a.name}, ${a.name}_len, ${x.at}, ${raw});`);
                        break;
                    }
                }
                if (x.mode === 'direct') {
                    this.line(indent, `es_sx_${a.elem}(${a.name}, ${x.at}, ${coerce(this.expr(v), v.type, F64)});`);
                    break;
                }
                if (x.mode === 'int') {
                    this.line(indent, `es_stk_${a.elem}(${a.name}, ${a.name}_len, ${x.at}, ${coerce(this.expr(v), v.type, F64)});`);
                    break;
                }
                this.line(indent, `es_st_${a.elem}(${a.name}, ${a.name}_len, ${coerce(this.expr(s.index), s.index.type, F64)}, ${coerce(this.expr(v), v.type, F64)});`);
                break;
            }
            case 'if': {
                let cond = coerce(this.expr(s.cond), s.cond.type, BOOL);
                if (this.temps.length > 0) {
                    // Its strings released before a branch can leave by return or break.
                    const c = this.temp('c');
                    this.line(indent, `int ${c} = ${cond};`);
                    this.releaseTemps(indent);
                    cond = c;
                }
                this.line(indent, `if (${test(cond)}) {`);
                this.stmts(s.then, indent + 1);
                if (s.otherwise.length > 0) {
                    this.line(indent, '} else {');
                    this.stmts(s.otherwise, indent + 1);
                }
                this.line(indent, '}');
                break;
            }
            case 'emit':
                this.emitCommand(s, indent);
                break;
            case 'throw':
                this.line(indent, `es_throw_any(${this.strOwned(s.value)});`);
                this.line(indent, `goto ${this.throwTo()};`);
                break;
            case 'try': {
                const outer = this.handler;
                const at = this.temp('catch'), after = this.temp('tried');
                const mark = this.lines.length;
                this.handler = at;
                this.stmts(s.body, indent);
                this.handler = outer;
                // Where nothing in it throws the handler is dead, and there for C to see what it names used.
                const dead = !this.lines.slice(mark).some((l) => l.includes(`goto ${at};`));
                this.line(indent, dead ? 'if (0) {' : `goto ${after};`);
                if (!dead) this.line(indent, `${at}:;`);
                if (s.caught === null) this.line(indent, 'es_any_release(es_caught());');
                else {
                    const l = this.local(s.caught);
                    this.line(indent, `{ es_any es_v = es_caught(); es_any_release(${cName(l)}); ${cName(l)} = es_v; }`);
                }
                this.stmts(s.handler, indent);
                this.line(indent, dead ? '}' : `${after}:;`);
                break;
            }
            case 'block': {
                const end = this.temp('end');
                const mark = this.lines.length;
                this.ends.set(s.id, end);
                this.stmts(s.body, indent);
                if (this.lines.slice(mark).some((l) => l.includes(`goto ${end};`))) this.line(indent, `${end}:;`);
                break;
            }
            case 'leave':
                this.releaseTemps(indent);
                // Out of a loop's fast copy, with what it holds beside.
                if (this.outside?.has(s.block)) for (const line of this.handBack) this.line(indent, line);
                this.line(indent, `goto ${this.ends.get(s.block)!};`);
                break;
            case 'rowLoop':
                this.rowLoop(s, indent);
                break;
            case 'while':
                this.whileLoop(s, indent);
                break;
        }
    }

    /** A record appended to a channel: only a system has one (emitSystem.ts). */
    protected emitCommand(_s: Stmt & { s: 'emit' }, _indent: number): void {
        throw new Error('codegen: an emit outside a system');
    }

    /** A walk of a query's rows: only a system has one (emitSystem.ts). */
    protected rowLoop(_s: Stmt & { s: 'rowLoop' }, _indent: number): void {
        throw new Error('codegen: a row loop outside a system');
    }

    /** A module-level pure function: numbers in, one number out, no world. */
    fn(f: EirFn, facts: FnFacts | null = null): void {
        this.bind([...f.params, ...f.locals]);
        this.line(0, `${fnSignature(f)} {`);
        // An unread parameter or local is a warning, and generated code has none.
        const reads = new Set<number>();
        readsOf(f.body, reads);
        for (const p of f.params) {
            // An array is two C parameters, and code may use only one of them.
            if (p.type.k === 'array') this.line(1, `(void)${cName(p)}; (void)${cName(p)}_len;`);
            else if (!reads.has(p.id)) this.line(1, `(void)${cName(p)};`);
        }
        this.view = facts;
        this.planFor = (v) => planLocals(f, {
            range: v.range, localRange: v.localRange, intLocals: v.intLocals, guarded: v.guarded,
            effects: (e) => this.writes(e), elem: (p) => this.elemOf(p), inside: (index) => v.insideIndex.has(index),
        });
        this.held = facts ? this.planFor(facts) : new Map();
        const parts = facts ? this.spanReads(f) : new Set<number>();
        this.borrows = facts ? borrowedLocals(f, facts.ssa, (name) => !this.unit.writers.has(name), this.unit.structDefs, (id, e) => parts.has(id) && this.cutsPart(e)) : new Set();
        this.spanLocals = new Set([...parts].filter((id) => this.borrows.has(id)));
        const own = writtenParams(f);
        this.refLocals = [...f.params.filter((p) => own.has(p.id)), ...f.locals.filter((l) => isRef(l.type) && !this.borrows.has(l.id))];
        const letGo = (): void => { for (const l of this.refLocals) this.line(1, `${refFns(l.type).release}(${cName(l)});`); };
        this.declare(f.locals, reads, 1);
        for (const p of f.params) if (own.has(p.id)) this.line(1, `(void)${refFns(p.type).retain}(${cName(p)});`);
        for (const id of storedObjects(f.body)) {
            const l = this.local(id);
            this.line(1, `${structC((l.type as { name: string }).name)} ${cName(l)}_st;`);
        }
        const mark = this.lines.length;
        // What a throw ends at: everything the function holds let go, and some value returned that no caller reads.
        const unwind = (): void => {
            if (!this.lines.slice(mark).some((l) => l.includes('goto es_unwind;'))) return;
            if (f.ret.k === 'void' || f.ret.k === 'struct') this.line(1, 'return;');
            this.line(0, 'es_unwind:');
            letGo();
            this.line(1, f.ret.k === 'void' || f.ret.k === 'struct' ? 'return;' : `return ${zeroOf(f.ret)};`);
        };
        this.fnFacts = facts ?? null;
        this.stmts(f.body, 1);
        this.fnFacts = null;
        if (f.ret.k === 'void') letGo();
        unwind();
        this.line(0, '}');
        this.line(0, '');
    }
}
