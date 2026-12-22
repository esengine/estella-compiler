// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    codegen/emitState.ts
 * @brief   What an emitter knows at each point of the C it is writing, and the lines it wrote.
 *
 * @details The emitter of one function or system is built in layers, each a class of its own over the one
 *          before, each answering one kind of question:
 *
 *          - here, the state: the lines, the locals and how each is held, the current statement's temps
 *            and where a throw in it goes, and the facts the code being written may lean on;
 *          - emitPlaces.ts, numbers and places: an expression in a representation, a field or an array
 *            element, operands in JS's order, a call;
 *          - emitRefs.ts, strings, arrays and objects, each borrowed or owned;
 *          - emitLoops.ts, loops: a counted loop's fast copy, a region's speculated copy, a parallel one;
 *          - emitFn.ts, expressions and statements, and a module function;
 *          - emitSystem.ts, what only a system has: row loops, commands and events.
 *
 *          A layer reaches an upper one only through the abstract methods it declares, `expr` and
 *          `borrowed` and `stmts`, which the expressions and statements answer.
 */
import { C_TYPE, isInt, Reprs, type Held, type Repr as NumRepr } from '../reprs';
import type { FnFacts, Region } from '../facts';
import type { Range } from '../ranges';
import type { AbiLayout } from '../abi';
import type { Affine } from '../loops';
import { STR_RECEIVER_OPS, BUF_THROWS, BUF_WRITES, COLL_WRITES, type ArrayElem, type BufOp, type CollOp, type EirType, type Expr, type ListOp, type Local, type Place, type Stmt, type StructDef } from '../eir';
import { nothingYet, ARRAY_C, cName, cType, decl, MUTATES, refFns, zeroOf } from './ctypes';

/** What the emitters of one translation unit share: its layout, its offsets and literals, its module's facts. */
export interface Unit {
    readonly layout: AbiLayout;
    /** Offset macros the unit turned out to need. */
    readonly offsets: Map<string, number>;
    /** String literals by text, as the statics the module defines: shared across its functions. */
    readonly literals: Map<string, string>;
    /** The module's object shapes, by name. */
    readonly structDefs: ReadonlyMap<string, StructDef>;
    /** The module's functions that write nothing a caller sees (effects.ts). */
    readonly pure: ReadonlySet<string>;
    /** The module's functions that may throw: a call to one is followed by a test of es_thrown. */
    readonly throwers: ReadonlySet<string>;
    /** The ones that may write what a caller sees, and so may let go of what it holds; those that throw a value of the program's. */
    readonly writers: ReadonlySet<string>;
    readonly raisers: ReadonlySet<string>;
    /** The module holds arrays of strings: a string may be undefined, and a method of it throws. */
    readonly undefStrings: boolean;
    /** The names a throw may name (a field, a string method), each by the number es_throw records: the table is
     *  beside the module, which may hold no string of its own (thrown_exports.h). */
    readonly throwNames: Map<string, number>;
    /** Whether the module catches what is thrown. */
    readonly catches: boolean;
}

/** `pre` evaluated in order by C's comma, then `body`. */
export function seq(pre: readonly string[], body: string): string {
    return pre.length === 0 ? body : `(${pre.join(', ')}, ${body})`;
}

/** A counted loop whose fast copy is being emitted (emitLoops.ts). */
export interface FastFrame {
    readonly v: number;
    /** The index the frame's accesses use: a uint32_t beside the counter, or an int64 counter itself. */
    readonly k: string;
    /** Set when `k` is the counter (an int64 local, or a parallel loop's own), which its step moves. */
    readonly own: boolean;
    readonly arrays: ReadonlySet<number>;
    /** Each index the entry tested, as `a * v + c`. */
    readonly at: ReadonlyMap<Expr, Affine>;
}

/** The facts a plan of locals is made from. */
export interface PlanFacts {
    range(e: Expr): Range | null;
    localRange(id: number): Range | null;
    readonly intLocals: ReadonlySet<number>;
    readonly insideIndex: ReadonlySet<Expr>;
    /** Writes a guard checks before they are stored (a region's): they convert there whatever their value's representation. */
    readonly guarded?: ReadonlySet<Stmt>;
}

/** How `plan` holds local `id` as a number, under facts whose int locals are `view`'s. */
export function reprIn(plan: ReadonlyMap<number, Held>, view: { readonly intLocals: ReadonlySet<number> } | null, id: number): NumRepr {
    const h = plan.get(id);
    if (typeof h === 'object') return 'f64';
    return h !== undefined && view?.intLocals.has(id) ? h : 'f64';
}

export abstract class EmitterState {
    protected readonly lines: string[] = [];
    protected readonly byId = new Map<number, Local>();
    protected readonly owners = new Map<number, string>();
    /** The counted loops whose fast copy is being emitted, innermost last. */
    protected readonly fast: FastFrame[] = [];
    /** Numbers the per-loop index names, so two loops never declare one twice. */
    protected counters = 0;
    /** Emitting the body of a parallel loop, or the serial loop beside it: no loop in it is made parallel. */
    protected inParallel = false;
    /** The current statement's own strings and arrays, each with what releases it when it is done. */
    protected temps: [string, string][] = [];
    /** What the current statement declares before its first line: those strings, and the values it holds in order. */
    protected decls: string[] = [];
    /** The module function's string and array locals, released before it returns. */
    protected refLocals: readonly Local[] = [];
    /**
     * Where a `return` goes instead of returning: a system's one exit, which lets go of what it holds and writes back
     * what it appended. Null in a function, whose `return` returns.
     */
    protected exitLabel: string | null = null;
    /** The function's locals that borrow what they hold (ownership.ts): written with no count, let go of never. */
    protected borrows: ReadonlySet<number> = new Set();
    /** Among them, the locals held as spans: parts of strings held elsewhere. */
    protected spanLocals: ReadonlySet<number> = new Set();
    /** Where a throw in the current lines goes: their handler, which releases their temps; named when first used. */
    protected throwLabel: string | null = null;
    /** Where a throw ends up: past everything the function holds, or at the handler of the try it is in. */
    protected handler = 'es_unwind';
    /** The blocks around the fast copy being written (regionLoop), left by name from inside it. */
    protected outside: ReadonlySet<number> | null = null;
    /** The end of each block a `leave` names, as these lines have it. */
    protected readonly ends = new Map<number, string>();
    /** Every temp the current lines made, released or not: what their handler releases. */
    protected scopeTemps: [string, string][] = [];
    protected scopes = 0;
    /** How each local of the code being emitted is held (reprs.ts planLocals): the function's plan, or a fast copy's. */
    protected held = new Map<number, Held>();
    /** The plan of the function's locals under some facts: the function's own, or a region's (regionLoop). */
    protected planFor: ((facts: PlanFacts) => Map<number, Held>) | null = null;
    /** The locals a fast copy holds otherwise than the function does: each has a C variable of its own there. */
    protected shadows: ReadonlySet<number> = new Set();
    /** What a fast copy's end, or a failed guard in it, writes back: each written shadow as the function holds it. */
    protected handBack: readonly string[] = [];
    /** The function being emitted's facts, whose regions a loop may be the fast copy of. */
    protected fnFacts: FnFacts | null = null;
    /** The facts the code being emitted reads: the function's, or a region's in its fast copy. */
    protected view: { range(e: Expr): Range | null; readonly intLocals: ReadonlySet<number>; readonly insideIndex: ReadonlySet<Expr> } | null = null;
    /** Emitting a region's fast copy: the region, and where each guarded write goes on when its guard fails. */
    protected spec: Region | null = null;
    protected readonly deopts = new Map<Stmt, string>();
    /** Where a failed guard whose value is already exact lands: just after its statement in the plain copy. */
    protected readonly deoptsAfter = new Map<Stmt, string>();
    /** Emitting the plain copy behind a fast one: the guarded writes a fast copy jumps to, each labelled. */
    protected landings: ReadonlyMap<Stmt, string> | null = null;
    protected landingsAfter: ReadonlyMap<Stmt, string> | null = null;

    constructor(protected readonly unit: Unit) {}

    get text(): string { return this.lines.join('\n'); }

    /** A local held as an int64: every value it holds is a whole number within 2^53. */
    protected intLocal(id: number): boolean {
        return isInt(this.localRepr(id));
    }

    /** The element type a local carrying raw elements is held as, if it is one. */
    protected rawOf(id: number): ArrayElem | undefined {
        const h = this.held.get(id);
        return typeof h === 'object' ? h.raw : undefined;
    }

    /** How a local is held as a number, by the plan of the code being emitted. */
    protected localRepr(id: number): NumRepr {
        return reprIn(this.held, this.view, id);
    }

    /** A local's C name: one a fast copy holds otherwise has a variable of its own there. */
    protected lname(id: number): string {
        const l = this.local(id);
        return this.shadows.has(id) ? `${cName(l)}_s` : cName(l);
    }

    /** Each numeric expression's representation (reprs.ts), as this copy holds its locals; made again when that changes. */
    protected reprsFor: { view: unknown; held: unknown; spec: unknown; reprs: Reprs } | null = null;
    protected get reprs(): Reprs {
        const at = this.reprsFor;
        if (at && at.view === this.view && at.held === this.held && at.spec === this.spec) return at.reprs;
        const reprs = new Reprs({
            range: (e) => this.view?.range(e) ?? null,
            local: (id) => this.localRepr(id),
            effects: (e) => this.writes(e),
            elem: (p) => this.elemOf(p),
            inside: (index) => !!this.view?.insideIndex.has(index),
        });
        this.reprsFor = { view: this.view, held: this.held, spec: this.spec, reprs };
        return reprs;
    }

    /** The element type of the array a place holds, or null for anything else. */
    protected elemOf(p: Place): ArrayElem | null {
        if (p.p !== 'local') return null;
        const t = this.byId.get(p.id)?.type;
        return t?.k === 'array' ? t.elem : null;
    }

    /**
     * A temp's C name: `es`, a letter for its kind, a number. Apart from the runtime's names, which all start
     * `es_`, and from a local's, which all end `_` and its id: a temp `es_u32` once called es_u32() away.
     */
    protected temp(kind: string): string {
        return `es${kind}${this.counters++}`;
    }

    /** A literal's static object. */
    protected lit(value: string): string {
        if (value === '') return 'ES_STR_EMPTY';
        let name = this.unit.literals.get(value);
        if (!name) { name = `es_lit${this.unit.literals.size}`; this.unit.literals.set(value, name); }
        return `ES_LIT(${name})`;
    }

    /**
     * A string the current statement made, held until it is done. Made where
     * it stands, so it is made only when JS would make it (not in a branch
     * not taken) and in JS's order; NULL until then, and released if made.
     */
    protected tempOwned(owned: string, type: EirType): string {
        const t = this.temp('s');
        this.decls.push(`${cType(type)}${t} = ${nothingYet(type)};`);
        this.temps.push([t, refFns(type).made]);
        this.scopeTemps.push([t, refFns(type).made]);
        return `(${t} = ${owned})`;
    }

    /** The number es_throw records for `name`, its place in the unit's table of thrown names. */
    protected throwName(name: string): number {
        let at = this.unit.throwNames.get(name);
        if (at === undefined) { at = this.unit.throwNames.size; this.unit.throwNames.set(name, at); }
        return at;
    }

    /** Where a throw goes from here: the current lines' handler. */
    protected throwTo(): string {
        // Outside any statement's lines nothing is made to let go of.
        if (this.scopes === 0) return this.handler;
        if (!this.throwLabel) this.throwLabel = `es_throw${this.counters++}`;
        return this.throwLabel;
    }

    /**
     * Whether `e`, a string or an object, may be undefined where it is read: what the analysis cannot rule out (a
     * value made here, or one a check before it already read, is not). Without facts (a system), it may.
     */
    protected mayBeUndefined(e: Expr): boolean {
        const r = this.view?.range(e);
        return !r || r.undef || r.nul === true;
    }

    /** `o`, an object of type `t`, tested first: undefined throws (`kind` 1 a read, 2 a write of `field`). */
    protected defined(o: string, t: EirType, kind: 1 | 2, field: string): string {
        const v = this.temp('o');
        const test = t.k === 'string' ? `if (es_str_nil(${v})) { es_throw(${v} == ES_STR_UNDEF ? ${kind} : ${kind + 2}, ${this.throwName(field)}u); goto ${this.throwTo()}; } `
            : t.k === 'bool' ? `if (es_bool_nil(${v}, 3)) { es_throw(es_bool_nil(${v}, 1) ? ${kind} : ${kind + 2}, ${this.throwName(field)}u); goto ${this.throwTo()}; } `
            : t.k === 'f64' ? `if (es_num_nil(${v}, 3)) { es_throw(es_num_nil(${v}, 1) ? ${kind} : ${kind + 2}, ${this.throwName(field)}u); goto ${this.throwTo()}; } ` : this.throwNil(v, kind, field);
        return `({ ${decl(cType(t), v)} = ${o}; ${test}${v}; })`;
    }

    /** The test of `v`, an object's address, for nothing: it throws JS's TypeError, naming which nothing it was. */
    protected throwNil(v: string, kind: 1 | 2, field: string): string {
        return `if (!ES_HELD(${v})) { es_throw((void *)${v} == (void *)ES_UNDEF ? ${kind} : ${kind + 2}, ${this.throwName(field)}u); goto ${this.throwTo()}; } `;
    }

    /** A call `c` to a function of the module: one that may throw is followed by the test, and leaves when it threw. */
    protected thrown(c: string, name: string, ret: EirType): string {
        if (!this.unit.throwers.has(name)) return c;
        if (ret.k === 'void' || ret.k === 'struct') return `({ ${c}; if (es_thrown) goto ${this.throwTo()}; })`;
        const r = this.temp('r');
        return `({ ${decl(cType(ret), r)} = ${c}; if (es_thrown) goto ${this.throwTo()}; ${r}; })`;
    }

    /** Whether `e` calls a function that may write memory: an array, an object, the module's state. */
    protected writes(e: Expr): boolean {
        let found = false;
        JSON.stringify(e, (_k, v: unknown) => {
            const c = v as { e?: string; target?: { k: string; name?: string } } | null;
            if (c && c.e === 'call' && c.target?.k === 'fn' && !this.unit.pure.has(c.target.name!)
                && (this.unit.writers.has(c.target.name!) || this.unit.raisers.has(c.target.name!) || this.unit.catches)) found = true;
            if (c && c.e === 'lop' && MUTATES.has((c as { op: ListOp }).op)) found = true;
            // A bind writes its local: what stands beside it in C must not run between the write and its read.
            if (c && c.e === 'bind') found = true;
            if (c && c.e === 'cop' && COLL_WRITES.has((c as { op: CollOp }).op)) found = true;
            if (c && c.e === 'oop' && (c as { op: string }).op === 'set') found = true;
            // One that throws does so before what follows it, too.
            if (c && c.e === 'bop' && (BUF_WRITES.has((c as { op: BufOp }).op) || BUF_THROWS.has((c as { op: BufOp }).op))) found = true;
            // Which of two throws is the first is seen where the module catches what is thrown.
            if (c && this.unit.catches && this.throwsAt(c as unknown as Expr)) found = true;
            return found ? undefined : v;
        });
        return found;
    }

    /** Whether `e` itself, its parts aside, may throw for something that is not there. */
    private throwsAt(e: Expr): boolean {
        return (e.e === 'needs' && this.mayBeUndefined(e.v)) || (e.e === 'oop' && e.op === 'get' && this.mayBeUndefined(e.args[0]!))
            || (e.e === 'strop' && this.unit.undefStrings && STR_RECEIVER_OPS.has(e.op) && this.mayBeUndefined(e.args[0]!));
    }

    /** Whether nothing a call does can change `e`'s value: it reads only locals, which no callee reaches. */
    protected stable(e: Expr): boolean {
        switch (e.e) {
            case 'const': case 'text': case 'str': case 'len': return true;
            case 'read': return e.place.p === 'local' && e.type.k !== 'struct';
            case 'nil': case 'state': return true;
            case 'neg': case 'not': case 'as': case 'isnil': case 'cast': case 'mix': case 'pick': case 'is': return this.stable(e.v);
            case 'absent': return true;
            case 'mop': return e.args.every((a) => this.stable(a));
            // Thrown before what follows is evaluated, where it may be.
            case 'needs': return !this.mayBeUndefined(e.v) && this.stable(e.v);
            case 'nileq': return this.stable(e.l) && this.stable(e.r);
            case 'bin': case 'logic': return this.stable(e.l) && this.stable(e.r);
            case 'select': return this.stable(e.cond) && this.stable(e.then) && this.stable(e.otherwise);
            case 'strop': return e.args.every((a) => this.stable(a));
            case 'call': return e.target.k === 'math' && e.args.every((a) => this.stable(a));
            default: return false;
        }
    }

    /** Release the current statement's strings, the ones it made, now. */
    protected releaseTemps(indent: number): void {
        for (const [t, made] of this.temps) this.line(indent, `${made}(${t});`);
        this.temps = [];
    }

    /** Lines whose strings and held values are their own: declared before them, released after. */
    protected scoped(indent: number, emit: () => void): void {
        const outer = [this.temps, this.decls, this.throwLabel, this.scopeTemps] as const;
        this.temps = [];
        this.decls = [];
        this.throwLabel = null;
        this.scopeTemps = [];
        const mark = this.lines.length;
        this.scopes++;
        emit();
        this.scopes--;
        this.releaseTemps(indent);
        // Only the temps the lines use: an expression built and set aside (an index tried one way, then
        // written another) leaves temps nothing reads.
        const body = this.lines.slice(mark).join('\n');
        const uses = (name: string): boolean => new RegExp(`\\b${name}\\b`).test(body);
        const used = this.decls.filter((d) => uses(/(es[a-z]+\d+)(?:\[\w+\])?(?: =|;)/.exec(d)![1]!));
        // A throw in the lines lets go of what they made, then of what the function holds.
        if (this.throwLabel && body.includes(`goto ${this.throwLabel};`)) {
            const release = this.scopeTemps.filter(([t]) => uses(t)).map(([t, made]) => `${made}(${t});`);
            this.line(indent, `if (0) { ${this.throwLabel}: ${[...release, `goto ${this.handler};`].join(' ')} }`);
        }
        if (used.length > 0) this.lines.splice(mark, 0, ...used.map((d) => `${'    '.repeat(indent)}${d}`));
        [this.temps, this.decls, this.throwLabel, this.scopeTemps] = outer;
    }

    protected bind(locals: readonly Local[]): void {
        for (const l of locals) {
            this.byId.set(l.id, l);
            if (l.type.k === 'comp' || l.type.k === 'res') this.owners.set(l.id, l.type.name);
        }
    }

    protected line(indent: number, text: string): void {
        this.lines.push(`${'    '.repeat(indent)}${text}`);
    }

    protected local(id: number): Local {
        const l = this.byId.get(id);
        if (!l) throw new Error(`codegen: local %${id} is used but never declared`);
        return l;
    }

    /**
     * Function-scope locals. A declared local nobody reads would draw a warning,
     * and a warning in generated code is a warning nobody will ever read — so it
     * is spelled `(void)` here rather than silenced at the compiler.
     */
    protected declare(locals: readonly Local[], reads: ReadonlySet<number> | null, indent: number): void {
        for (const l of locals) {
            const raw = this.rawOf(l.id);
            if (raw) {
                this.line(indent, `${ARRAY_C[raw]} ${cName(l)} = 0;`);
                continue;
            }
            if (l.type.k === 'array') {
                this.line(indent, `${decl(cType(l.type), cName(l))} = NULL; uint32_t ${cName(l)}_len = 0; (void)${cName(l)}; (void)${cName(l)}_len;`);
                continue;
            }
            if (this.spanLocals.has(l.id)) {
                this.line(indent, `es_span ${cName(l)} = { NULL, 0u };`);
                if (reads && !reads.has(l.id)) this.line(indent, `(void)${cName(l)};`);
                continue;
            }
            const repr = this.localRepr(l.id);
            this.line(indent, isInt(repr) ? `${C_TYPE[repr]} ${cName(l)} = 0;` : `${decl(cType(l.type), cName(l))} = ${zeroOf(l.type)};`);
            if (reads && !reads.has(l.id)) this.line(indent, `(void)${cName(l)};`);
        }
    }
}
