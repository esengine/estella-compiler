// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    ssa.ts
 * @brief   A module function as a control-flow graph in SSA form.
 *
 * @details Every value is defined once. A local written in two places meets at
 *          a phi; `&&`, `||` and `?:` are branches, since an arm may call a
 *          function that writes an array. A condition is lowered as jumps
 *          (`branchOn`): each comparison in it, under `&&`, `||` and `!`, gives
 *          the side it leads to a `pi` of the locals it compared, a copy the
 *          analyses may know more about (`i < n` holds in the loop body, and in
 *          the right side of `i < n && ...`). Built with the method of
 *          Braun et al. (CC 2013): a block's phis are filled once it is sealed,
 *          when every predecessor is known.
 *
 *          The analyses read this; the C is still emitted from the EIR.
 */
import type { HostCall } from './host';
import { isRef, STR_RECEIVER_OPS, type ArrayElem, type BinOp, type EirFn, type EirType, type Expr, type MathFn, type Place, type Stmt,
    type StrOp, type ListOp, type ObjOp, type BufOp, type MixKind, type CollOp, type Nil } from './eir';

export type ValueId = number;

export type SsaOp =
    | { readonly op: 'param'; readonly index: number; readonly args: readonly ValueId[] }
    | { readonly op: 'const'; readonly value: number | boolean; readonly args: readonly ValueId[] }
    | { readonly op: 'bin'; readonly bin: BinOp; readonly args: readonly ValueId[] }
    | { readonly op: 'neg' | 'not' | 'len'; readonly args: readonly ValueId[] }
    | { readonly op: 'math'; readonly fn: MathFn; readonly args: readonly ValueId[] }
    | { readonly op: 'call'; readonly fn: string; readonly args: readonly ValueId[] }
    | { readonly op: 'load' | 'store'; readonly elem: ArrayElem; readonly args: readonly ValueId[] }
    | { readonly op: 'object'; readonly names: readonly string[]; readonly args: readonly ValueId[] }
    | { readonly op: 'field' | 'setField'; readonly path: readonly string[]; readonly args: readonly ValueId[] }
    /** One argument per predecessor, in the block's `preds` order. */
    | { readonly op: 'phi'; readonly args: ValueId[] }
    /** args[0], on the side of a branch where `cond` was `truth`. */
    | { readonly op: 'pi'; readonly cond: ValueId; readonly truth: boolean; readonly args: readonly ValueId[] }
    /** A read in code nothing reaches. */
    | { readonly op: 'dead'; readonly args: readonly ValueId[] }
    | { readonly op: 'text'; readonly value: string; readonly args: readonly ValueId[] }
    | { readonly op: 'strop'; readonly fn: StrOp; readonly made?: 0 | 1; readonly args: readonly ValueId[] }
    | { readonly op: 'lop'; readonly fn: ListOp; readonly args: readonly ValueId[] }
    | { readonly op: 'cop'; readonly fn: CollOp; readonly args: readonly ValueId[] }
    | { readonly op: 'bop'; readonly fn: BufOp; readonly args: readonly ValueId[] }
    /** args[0]'s elements, as an array a load and a store take. */
    | { readonly op: 'view'; readonly args: readonly ValueId[] }
    | { readonly op: 'mix' | 'pick' | 'absent'; readonly args: readonly ValueId[] }
    /**
     * Whether something from here to the next of these throws, for a `try` to take: a branch on it goes to the
     * handler, with every local as it is here. `scope` 0 where nothing takes a throw.
     */
    /** What JS does with an object it holds (host.ts). */
    | { readonly op: 'host'; readonly of: HostCall; readonly args: readonly ValueId[] }
    | { readonly op: 'raised'; readonly scope: number; readonly args: readonly ValueId[] }
    /** What the handler is given. */
    | { readonly op: 'caught'; readonly args: readonly ValueId[] }
    | { readonly op: 'raise'; readonly args: readonly ValueId[] }
    | { readonly op: 'is'; readonly kinds: readonly MixKind[]; readonly shape?: string; readonly args: readonly ValueId[] }
    | { readonly op: 'mop'; readonly fn: 'eq' | 'truth' | 'text'; readonly args: readonly ValueId[] }
    | { readonly op: 'cast'; readonly args: readonly ValueId[] }
    | { readonly op: 'nil'; readonly which: 1 | 2; readonly args: readonly ValueId[] }
    /** The module's variables' object (eir.ts `state`). */
    | { readonly op: 'state'; readonly args: readonly ValueId[] }
    | { readonly op: 'as'; readonly args: readonly ValueId[] }
    | { readonly op: 'isnil'; readonly which: Nil; readonly args: readonly ValueId[] }
    | { readonly op: 'nileq'; readonly args: readonly ValueId[] }
    | { readonly op: 'oop'; readonly fn: ObjOp; readonly field: string; readonly lacks?: boolean; readonly args: readonly ValueId[] }
    /**
     * args[0], read as the receiver of a method or a field named `method`: undefined throws here (a method's before
     * its other arguments are taken, a field write's once its value is). The value is args[0], not undefined.
     */
    | { readonly op: 'defined'; readonly method: string; readonly write: boolean; readonly args: readonly ValueId[] }
    /** args[0], taken by a local of a string, array or object: where the local lets go of what it held (ownership.ts). */
    | { readonly op: 'hold'; readonly local: number; readonly args: readonly ValueId[] };

export type SsaInst = SsaOp & { readonly id: ValueId; readonly type: EirType; readonly block: number };

export type SsaTerm =
    | { readonly k: 'jump'; readonly to: number }
    | { readonly k: 'branch'; readonly cond: ValueId; readonly then: number; readonly otherwise: number }
    | { readonly k: 'return'; readonly value: ValueId | null };

export interface SsaBlock {
    readonly id: number;
    readonly preds: number[];
    readonly phis: SsaInst[];
    readonly insts: SsaInst[];
    term: SsaTerm | null;
}

export interface SsaFn {
    readonly name: string;
    readonly ret: EirType;
    readonly params: readonly ValueId[];
    readonly blocks: readonly SsaBlock[];
    /** Every value by id. */
    readonly values: readonly SsaInst[];
    /** The `===`/`!==` comparisons, by the value each defines. */
    readonly equalities: readonly ValueId[];
    /** The values each EIR expression made: one per place it was lowered, a step copied before a `continue` twice. */
    readonly exprs: ReadonlyMap<Expr, readonly ValueId[]>;
    /** Every value each EIR local held. */
    readonly locals: ReadonlyMap<number, readonly ValueId[]>;
    /** The `store` each EIR store statement made, one per place it was lowered. */
    readonly stores: ReadonlyMap<Stmt, readonly ValueId[]>;
    /** The value each `let` or local `assign` statement wrote. */
    readonly writes: ReadonlyMap<Stmt, readonly ValueId[]>;
}

function note<K>(m: Map<K, ValueId[]>, k: K, v: ValueId): void {
    const list = m.get(k);
    if (!list) m.set(k, [v]); else if (!list.includes(v)) list.push(v);
}

const BOOL: EirType = { k: 'bool' };
const F64: EirType = { k: 'f64' };
const COMPARISONS: ReadonlySet<BinOp> = new Set<BinOp>(['<', '<=', '>', '>=', '==', '!=']);

/** A condition whose operands are known better on each side of a branch on it. */
function narrows(c: SsaInst): boolean {
    return c.op === 'isnil' || (c.op === 'bin' && COMPARISONS.has(c.bin));
}

class Builder {
    private readonly blocks: SsaBlock[] = [];
    private readonly values: SsaInst[] = [];
    private readonly defs = new Map<number, Map<number, ValueId>>();
    private readonly sealed = new Set<number>();
    private readonly incomplete = new Map<number, Map<number, SsaInst>>();
    private readonly types = new Map<number, EirType>();
    private readonly equalities: ValueId[] = [];
    /** Innermost last: where `break` and `continue` go. */
    private readonly loops: { header: number; exit: number }[] = [];
    private cur: number;
    /** The handlers of the tries being built, innermost last; and past the end of each block a `leave` names. */
    private readonly handlers: number[] = [];
    private readonly ends = new Map<number, number>();

    constructor(private readonly fn: EirFn) {
        for (const l of [...fn.params, ...fn.locals]) this.types.set(l.id, l.type);
        this.cur = this.block();
        this.seal(this.cur);
    }

    private block(): number {
        const id = this.blocks.length;
        this.blocks.push({ id, preds: [], phis: [], insts: [], term: null });
        return id;
    }

    private emit(op: SsaOp, type: EirType, block = this.cur): ValueId {
        const id = this.values.length;
        const inst = { ...op, id, type, block } as SsaInst;
        this.values.push(inst);
        if (op.op === 'phi') this.blocks[block]!.phis.push(inst); else this.blocks[block]!.insts.push(inst);
        return id;
    }

    private end(term: SsaTerm): void {
        const b = this.blocks[this.cur]!;
        if (b.term) return;
        b.term = term;
        if (term.k === 'jump') this.blocks[term.to]!.preds.push(this.cur);
        if (term.k === 'branch') {
            this.blocks[term.then]!.preds.push(this.cur);
            this.blocks[term.otherwise]!.preds.push(this.cur);
        }
    }

    /** Start emitting into `b`; after a `return` or `break`, a block nothing reaches. */
    private enter(b: number): void {
        this.cur = b;
    }

    private afterExit(): void {
        const dead = this.block();
        this.seal(dead);
        this.enter(dead);
    }

    // --- Braun et al.: variables, phis, sealing ---------------------------------

    private write(v: number, b: number, value: ValueId): void {
        note(this.localValues, v, value);
        let m = this.defs.get(v);
        if (!m) this.defs.set(v, (m = new Map()));
        m.set(b, value);
    }

    /** `v` given `value` by the program: from here on a throw finds it so. */
    private assign(v: number, value: ValueId): void {
        this.write(v, this.cur, value);
        if (this.handlers.length > 0) this.point();
    }

    /** Where a throw may happen from here on: an edge to the handler from a block that ends here. */
    private point(): void {
        const handler = this.handlers[this.handlers.length - 1];
        const cond = this.emit({ op: 'raised', scope: this.handlers.length, args: [] }, BOOL);
        if (handler === undefined) return;
        const next = this.block();
        this.end({ k: 'branch', cond, then: handler, otherwise: next });
        this.seal(next);
        this.enter(next);
    }

    private read(v: number, b: number): ValueId {
        // An array is a parameter nothing reassigns: one value everywhere, so a
        // length and an index name the same array wherever they are read.
        const array = this.arrays.get(v);
        if (array !== undefined) return array;
        const local = this.defs.get(v)?.get(b);
        if (local !== undefined) return local;
        return this.readRecursive(v, b);
    }

    private readRecursive(v: number, b: number): ValueId {
        const type = this.types.get(v) ?? F64;
        const block = this.blocks[b]!;
        let value: ValueId;
        if (!this.sealed.has(b)) {
            value = this.emit({ op: 'phi', args: [] }, type, b);
            let m = this.incomplete.get(b);
            if (!m) this.incomplete.set(b, (m = new Map()));
            m.set(v, this.values[value]!);
        } else if (block.preds.length === 0) {
            value = this.emit({ op: 'dead', args: [] }, type, b);
        } else if (block.preds.length === 1) {
            value = this.read(v, block.preds[0]!);
        } else {
            value = this.emit({ op: 'phi', args: [] }, type, b);
            this.write(v, b, value);
            this.fill(v, this.values[value]!);
        }
        this.write(v, b, value);
        return value;
    }

    private fill(v: number, phi: SsaInst): void {
        const args = (phi as { args: ValueId[] }).args;
        for (const p of this.blocks[phi.block]!.preds) args.push(this.read(v, p));
    }

    private seal(b: number): void {
        for (const [v, phi] of this.incomplete.get(b) ?? []) this.fill(v, phi);
        this.incomplete.delete(b);
        this.sealed.add(b);
    }

    /**
     * Take out each phi that is one value and itself: what a local not written in a loop reads at its head. What is
     * known of the value would be lost there, a range widened round a loop that never changes it.
     */
    private simplify(): void {
        const same = new Map<ValueId, ValueId>();
        const of = (v: ValueId): ValueId => { let at = v; for (let to = same.get(at); to !== undefined; to = same.get(at)) at = to; return at; };
        for (let more = true; more;) {
            more = false;
            for (const b of this.blocks) {
                for (const phi of b.phis) {
                    if (same.has(phi.id)) continue;
                    const others = new Set(phi.args.map(of).filter((v) => v !== phi.id));
                    const [one] = others;
                    if (others.size !== 1 || one === undefined) continue;
                    same.set(phi.id, one);
                    more = true;
                }
            }
        }
        if (same.size === 0) return;
        const each = (list: ValueId[]): void => { const to = [...new Set(list.map(of))]; list.splice(0, list.length, ...to); };
        for (const b of this.blocks) {
            const phis = b.phis as SsaInst[];
            const kept = phis.filter((p) => !same.has(p.id));
            for (const p of phis) if (same.has(p.id)) this.values[p.id] = { op: 'dead', args: [], id: p.id, type: p.type, block: p.block };
            phis.splice(0, phis.length, ...kept);
            for (const i of [...b.phis, ...b.insts]) {
                const args = i.args as ValueId[];
                args.forEach((v, k) => { args[k] = of(v); });
                if (i.op === 'pi') (i as { cond: ValueId }).cond = of(i.cond);
            }
            const t = b.term;
            if (t?.k === 'branch') b.term = { ...t, cond: of(t.cond) };
            if (t?.k === 'return' && t.value !== null) b.term = { ...t, value: of(t.value) };
        }
        for (const m of [this.exprValues, this.localValues, this.storeValues, this.writeValues]) for (const list of m.values()) each(list as ValueId[]);
    }

    // --- expressions ------------------------------------------------------------

    private place(p: Place): ValueId {
        if (p.p === 'local') return this.read(p.id, this.cur);
        throw new Error('ssa: a field place is read through `field`');
    }

    expr(e: Expr): ValueId {
        const v = this.lower(e);
        note(this.exprValues, e, v);
        return v;
    }

    private lower(e: Expr): ValueId {
        switch (e.e) {
            case 'const': return this.emit({ op: 'const', value: e.value, args: [] }, e.type);
            case 'str': throw new Error('ssa: strings are not in the language layer');
            case 'read': {
                if (e.place.p === 'local') return this.read(e.place.id, this.cur);
                const base = this.place(e.place.base);
                return this.emit({ op: 'field', path: e.place.path, args: [base] }, e.type);
            }
            case 'bin': {
                const l = this.expr(e.l);
                const r = this.expr(e.r);
                const id = this.emit({ op: 'bin', bin: e.op, args: [l, r] }, e.type);
                if (e.op === '==' || e.op === '!=') this.equalities.push(id);
                return id;
            }
            case 'neg': return this.emit({ op: 'neg', args: [this.expr(e.v)] }, e.type);
            case 'not': return this.emit({ op: 'not', args: [this.expr(e.v)] }, e.type);
            case 'logic': {
                // `l && r` is `l ? r : false`; `l || r` is `l ? true : r`: the left side a condition the right knows.
                const right = this.block();
                const short = this.block();
                const join = this.block();
                if (e.op === '&&') this.branchOn(e.l, right, short, false); else this.branchOn(e.l, short, right, false);
                this.seal(right);
                this.seal(short);
                this.enter(short);
                const decided = this.emit({ op: 'const', value: e.op === '||', args: [] }, BOOL);
                this.end({ k: 'jump', to: join });
                this.enter(right);
                const r = this.expr(e.r);
                this.end({ k: 'jump', to: join });
                this.seal(join);
                this.enter(join);
                const args = this.blocks[join]!.preds.map((p) => (p === short ? decided : r));
                return this.emit({ op: 'phi', args }, BOOL);
            }
            case 'select': {
                const then = this.block();
                const otherwise = this.block();
                const join = this.block();
                this.branchOn(e.cond, then, otherwise, false);
                this.seal(then);
                this.seal(otherwise);
                this.enter(then);
                const a = this.expr(e.then);
                const aEnd = this.cur;
                this.end({ k: 'jump', to: join });
                this.enter(otherwise);
                const b = this.expr(e.otherwise);
                this.end({ k: 'jump', to: join });
                this.seal(join);
                this.enter(join);
                const args = this.blocks[join]!.preds.map((p) => (p === aEnd ? a : b));
                return this.emit({ op: 'phi', args }, e.type);
            }
            case 'svc': throw new Error('ssa: a service question is not in the language layer');
            case 'call': {
                const args = e.args.map((a) => this.expr(a));
                if (e.target.k === 'math') return this.emit({ op: 'math', fn: e.target.fn, args }, e.type);
                return this.emit({ op: 'call', fn: e.target.name, args }, e.type);
            }
            case 'index': {
                const arr = this.place(e.arr);
                const i = this.expr(e.index);
                return this.emit({ op: 'load', elem: this.elemOf(e.arr), args: [arr, i] }, e.type);
            }
            case 'len': return this.emit({ op: 'len', args: [this.place(e.arr)] }, e.type);
            case 'text': return this.emit({ op: 'text', value: e.value, args: [] }, e.type);
            case 'strop': {
                // Every argument, in order: none of them is skipped, as JS skips none. A method's receiver is tested
                // as it is read, before the rest are taken (STR_RECEIVER_OPS).
                if (!STR_RECEIVER_OPS.has(e.op)) return this.emit({ op: 'strop', fn: e.op, ...(e.made !== undefined ? { made: e.made } : {}), args: e.args.map((a) => this.expr(a)) }, e.type);
                const receiver = this.checked(e.args[0]!, this.expr(e.args[0]!), e.op);
                const args = [receiver, ...e.args.slice(1).map((a) => this.expr(a))];
                return this.emit({ op: 'strop', fn: e.op, args }, e.type);
            }
            case 'lop': {
                const args = e.args.map((a) => this.expr(a));
                return this.emit({ op: 'lop', fn: e.op, args }, e.type);
            }
            case 'cop': {
                const args = e.args.map((a) => this.expr(a));
                return this.emit({ op: 'cop', fn: e.op, args }, e.type);
            }
            case 'bop': {
                const args = e.args.map((a) => this.expr(a));
                return this.emit({ op: 'bop', fn: e.op, args }, e.type);
            }
            case 'mix': return this.emit({ op: 'mix', args: [this.expr(e.v)] }, e.type);
            case 'pick': return this.emit({ op: 'pick', args: [this.expr(e.v)] }, e.type);
            case 'is': return this.emit({ op: 'is', kinds: e.kinds, ...(e.shape ? { shape: e.shape } : {}), args: [this.expr(e.v)] }, e.type);
            case 'mop': {
                const args = e.args.map((a) => this.expr(a));
                return this.emit({ op: 'mop', fn: e.op, args }, e.type);
            }
            case 'absent': return this.emit({ op: 'absent', args: [] }, e.type);
            case 'cast': return this.emit({ op: 'cast', args: [this.expr(e.v)] }, e.type);
            case 'host': return this.emit({ op: 'host', of: { op: e.op, ...(e.name !== undefined ? { name: e.name } : {}) }, args: e.args.map((a) => this.expr(a)) }, e.type);
            case 'view': return this.emit({ op: 'view', args: [this.expr(e.v)] }, e.type);
            case 'nil': return this.emit({ op: 'nil', which: e.which, args: [] }, e.type);
            case 'seq': this.expr(e.first); return this.expr(e.body);
            case 'state': return this.emit({ op: 'state', args: [] }, e.type);
            case 'needs': return this.checked(e.v, this.expr(e.v), e.name, e.write);
            case 'as': return this.emit({ op: 'as', args: [this.expr(e.v)] }, e.type);
            case 'isnil': return this.emit({ op: 'isnil', which: e.which, args: [this.expr(e.v)] }, e.type);
            case 'nileq': {
                const l = this.expr(e.l);
                return this.emit({ op: 'nileq', args: [l, this.expr(e.r)] }, e.type);
            }
            case 'bind': {
                const v = this.held(e.id, this.expr(e.v));
                this.assign(e.id, v);
                return this.expr(e.body);
            }
            case 'oop': {
                // A field of undefined throws: a read as the object is read, a write once its value is taken (JS's
                // order). Either way the object is not undefined after it.
                if (e.op === 'get') {
                    const o = this.checked(e.args[0]!, this.expr(e.args[0]!), e.field);
                    return this.emit({ op: 'oop', fn: e.op, field: e.field, ...(e.lacks ? { lacks: true } : {}), args: [o] }, e.type);
                }
                if (e.op === 'set') {
                    const o = this.expr(e.args[0]!);
                    const v = this.expr(e.args[1]!);
                    this.checked(e.args[0]!, o, e.field, true);
                    return this.emit({ op: 'oop', fn: e.op, field: e.field, args: [o, v] }, e.type);
                }
                const args = e.args.map((a) => this.expr(a));
                return this.emit({ op: 'oop', fn: e.op, field: e.field, args }, e.type);
            }
            case 'object': {
                const args = e.fields.map(([, v]) => this.expr(v));
                return this.emit({ op: 'object', names: e.fields.map(([n]) => n), args }, e.type);
            }
        }
    }

    /**
     * `value`, the receiver `e` gave, read as a method's or a field's: a `defined`, which throws for undefined. A
     * local read so is the defined value once the expression ends (`settle`), so a later read knows it is not
     * undefined.
     */
    private checked(e: Expr, value: ValueId, method: string, write = false): ValueId {
        const v = this.emit({ op: 'defined', method, write, args: [value] }, this.values[value]!.type);
        if (e.e === 'read' && e.place.p === 'local' && !this.arrays.has(e.place.id)) this.refined.push([e.place.id, v, this.cur]);
        return v;
    }

    /** `v` as local `id` takes it: a `hold` where the local holds a counted value. */
    private held(id: number, v: ValueId): ValueId {
        const t = this.types.get(id);
        return t && isRef(t) ? this.emit({ op: 'hold', local: id, args: [v] }, t) : v;
    }

    /** Checks made in the expression being lowered, each a local's value from the end of it (see `settle`). */
    private refined: [number, ValueId, number][] = [];

    /**
     * The checks of the expression just lowered, taken as their locals' values from here: at the end of a full
     * expression, where C has a sequence point. Not before: C evaluates a call's arguments in an order of its own,
     * so within one expression a read the SSA puts after a check may run before it. A check in a block the
     * expression branched out of (`x && a.f`) ran on one path only, and is dropped.
     */
    private settle(): void {
        for (const [id, v, block] of this.refined) if (block === this.cur) this.write(id, this.cur, v);
        this.refined = [];
    }

    private elemOf(p: Place): ArrayElem {
        const t = p.p === 'local' ? this.types.get(p.id) : undefined;
        if (t?.k !== 'array') throw new Error('ssa: an index of something that is not an array');
        return t.elem;
    }

    /**
     * The condition `e` as jumps to `then` or `otherwise`, with no value of its own: `&&` and `||` go on to their right
     * side only where it decides, `!` swaps the targets, and each comparison reaches each target through a block of
     * its own, where the locals it read take a `pi`. `settle` for a statement's condition: each operand of `&&` and
     * `||` ends at a sequence point there, so its checks hold on from it; within an expression they wait for its end.
     */
    private branchOn(e: Expr, then: number, otherwise: number, settle: boolean): void {
        if (e.e === 'not') { this.branchOn(e.v, otherwise, then, settle); return; }
        if (e.e === 'logic') {
            const right = this.block();
            if (e.op === '&&') this.branchOn(e.l, right, otherwise, settle); else this.branchOn(e.l, then, right, settle);
            this.seal(right);
            this.enter(right);
            this.branchOn(e.r, then, otherwise, settle);
            return;
        }
        const cond = this.expr(e);
        if (settle) this.settle();
        const c = this.values[cond]!;
        if (!narrows(c)) { this.end({ k: 'branch', cond, then, otherwise }); return; }
        const yes = this.block();
        const no = this.block();
        this.end({ k: 'branch', cond, then: yes, otherwise: no });
        for (const [land, to, truth] of [[yes, then, true], [no, otherwise, false]] as const) {
            this.seal(land);
            this.enter(land);
            this.refine(cond, truth);
            this.end({ k: 'jump', to });
        }
    }

    /**
     * In the block one side of a branch on a comparison lands in, a `pi` of each local whose value the comparison
     * read: from here on, reads of that local see the pi.
     */
    private refine(cond: ValueId, truth: boolean): void {
        const c = this.values[cond]!;
        if (!narrows(c)) return;
        const pred = this.blocks[this.cur]!.preds[0];
        if (pred === undefined) return;
        for (const [v, m] of this.defs) {
            const t = this.types.get(v);
            // An ordering narrows numbers; a test for nothing, whatever may be nothing.
            if (!t || (c.op === 'bin' && t.k !== 'f64')) continue;
            // The local's value where the branch was taken: a local the comparison
            // read was read in that block, so its value is recorded there.
            const at = m.get(pred);
            if (at === undefined || !c.args.includes(at)) continue;
            this.write(v, this.cur, this.emit({ op: 'pi', cond, truth, args: [at] }, t));
        }
    }

    // --- statements -------------------------------------------------------------

    stmts(list: readonly Stmt[]): void {
        for (const s of list) this.stmt(s);
    }

    private stmt(s: Stmt): void {
        // A statement's checks are its own: one that left (a return) settled none.
        this.refined = [];
        switch (s.s) {
            // The value first: evaluating it may move on to another block.
            case 'let': {
                const v = this.held(s.id, this.expr(s.value));
                if (this.values[v]!.type.k === 'array') this.arrays.set(s.id, v); this.settle(); this.assign(s.id, v); note(this.writeValues, s, v); break; }
            case 'assign':
                if (s.target.p === 'local') {
                    const v = this.held(s.target.id, this.expr(s.value));
                    this.settle();
                    this.assign(s.target.id, v);
                    note(this.writeValues, s, v);
                } else {
                    const base = this.place(s.target.base);
                    const v = this.expr(s.value);
                    this.emit({ op: 'setField', path: s.target.path, args: [base, v] }, { k: 'void' });
                    this.settle();
                }
                break;
            case 'store': {
                const arr = this.place(s.arr);
                const i = this.expr(s.index);
                const v = this.expr(s.value);
                note(this.storeValues, s, this.emit({ op: 'store', elem: this.elemOf(s.arr), args: [arr, i, v] }, { k: 'void' }));
                this.settle();
                break;
            }
            case 'do': this.expr(s.value); this.settle(); break;
            case 'return':
                { const v = s.value ? this.expr(s.value) : null; this.end({ k: 'return', value: v }); }
                this.afterExit();
                break;
            case 'break':
                this.end({ k: 'jump', to: this.loops[this.loops.length - 1]!.exit });
                this.afterExit();
                break;
            case 'continue':
                this.end({ k: 'jump', to: this.loops[this.loops.length - 1]!.header });
                this.afterExit();
                break;
            case 'if': {
                const then = this.block();
                const otherwise = this.block();
                const join = this.block();
                this.branchOn(s.cond, then, otherwise, true);
                this.seal(then);
                this.seal(otherwise);
                this.enter(then);
                this.stmts(s.then);
                this.end({ k: 'jump', to: join });
                this.enter(otherwise);
                this.stmts(s.otherwise);
                this.end({ k: 'jump', to: join });
                this.seal(join);
                this.enter(join);
                break;
            }
            case 'while': {
                const header = this.block();
                const exit = this.block();
                this.end({ k: 'jump', to: header });
                this.enter(header);
                const body = this.block();
                this.branchOn(s.cond, body, exit, true);
                this.seal(body);
                this.loops.push({ header, exit });
                this.enter(body);
                this.stmts(s.body);
                this.end({ k: 'jump', to: header });
                this.loops.pop();
                this.seal(header);
                this.seal(exit);
                this.enter(exit);
                break;
            }
            case 'throw': {
                const v = this.expr(s.value);
                this.emit({ op: 'raise', args: [v] }, { k: 'void' });
                const handler = this.handlers[this.handlers.length - 1];
                this.end(handler === undefined ? { k: 'return', value: null } : { k: 'jump', to: handler });
                this.afterExit();
                break;
            }
            case 'try': {
                const handler = this.block();
                const after = this.block();
                this.handlers.push(handler);
                this.point();
                this.stmts(s.body);
                this.handlers.pop();
                this.end({ k: 'jump', to: after });
                this.seal(handler);
                this.enter(handler);
                const v = this.emit({ op: 'caught', args: [] }, this.types.get(s.caught ?? -1) ?? F64);
                if (s.caught !== null) this.write(s.caught, this.cur, this.held(s.caught, v));
                this.point();
                this.stmts(s.handler);
                this.end({ k: 'jump', to: after });
                this.seal(after);
                this.enter(after);
                this.point();
                break;
            }
            case 'block': {
                const after = this.block();
                this.ends.set(s.id, after);
                this.stmts(s.body);
                this.end({ k: 'jump', to: after });
                this.seal(after);
                this.enter(after);
                // Out of a try inside it, too.
                this.point();
                break;
            }
            case 'leave':
                this.end({ k: 'jump', to: this.ends.get(s.block)! });
                this.afterExit();
                break;
            case 'random': case 'emit': case 'rowLoop':
                throw new Error(`ssa: '${s.s}' is not in the language layer`);
        }
    }

    finish(): SsaFn {
        this.simplify();
        // A function that returns nothing may run off its end.
        this.end({ k: 'return', value: null });
        for (const b of this.blocks) if (!b.term) b.term = { k: 'return', value: null };
        return {
            name: this.fn.name,
            ret: this.fn.ret,
            params: this.paramIds,
            blocks: this.blocks,
            values: this.values,
            equalities: this.equalities,
            exprs: this.exprValues,
            locals: this.localValues,
            stores: this.storeValues,
            writes: this.writeValues,
        };
    }

    paramIds: ValueId[] = [];
    private readonly arrays = new Map<number, ValueId>();
    private readonly exprValues = new Map<Expr, ValueId[]>();
    private readonly localValues = new Map<number, ValueId[]>();
    private readonly storeValues = new Map<Stmt, ValueId[]>();
    private readonly writeValues = new Map<Stmt, ValueId[]>();

    params(): void {
        this.paramIds = this.fn.params.map((p, i) => {
            const id = this.emit({ op: 'param', index: i, args: [] }, p.type);
            this.write(p.id, this.cur, id);
            if (p.type.k === 'array') this.arrays.set(p.id, id);
            return id;
        });
    }
}

/** A module function in SSA form. */
export function buildSsa(fn: EirFn): SsaFn {
    const b = new Builder(fn);
    b.params();
    b.stmts(fn.body);
    return b.finish();
}

/** The SSA as text, for a test or a reader. */
export function printSsa(f: SsaFn): string {
    const v = (id: ValueId): string => `%${id}`;
    const inst = (i: SsaInst): string => {
        const args = i.args.map(v).join(', ');
        const what = i.op === 'bin' ? `${i.bin} ${args}` : i.op === 'const' ? String(i.value)
            : i.op === 'math' ? `Math.${i.fn}(${args})` : i.op === 'call' ? `${i.fn}(${args})`
                : i.op === 'pi' ? `pi ${args} if ${v(i.cond)} is ${i.truth}`
                    : i.op === 'field' || i.op === 'setField' ? `${i.op} ${args} .${i.path.join('.')}`
                        : i.op === 'param' ? `param ${i.index}` : `${i.op} ${args}`;
        return `    ${v(i.id)} = ${what}`;
    };
    const out = [`fn ${f.name}(${f.params.map(v).join(', ')})`];
    for (const b of f.blocks) {
        out.push(`  b${b.id} <- [${b.preds.map((p) => `b${p}`).join(', ')}]`);
        for (const i of [...b.phis, ...b.insts]) out.push(inst(i));
        const t = b.term!;
        out.push(t.k === 'jump' ? `    jump b${t.to}` : t.k === 'branch'
            ? `    branch ${v(t.cond)} ? b${t.then} : b${t.otherwise}` : `    return ${t.value === null ? '' : v(t.value)}`);
    }
    return out.join('\n');
}
