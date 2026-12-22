// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    codegen/emitLoops.ts
 * @brief   Loops: a counted loop's fast copy, a region's speculated copy and its guarded writes, a loop run on
 *          several threads.
 */
import { countedLoop, type CountedLoop, type Term } from '../loops';
import { parallelLoop, type ParallelLoop } from '../parallel';
import type { Region } from '../facts';
import { GUARD_BOUND } from '../ranges';
import { num } from '../runtime';
import { bindsIn, BOOL, F64, type Expr, type Local, type Stmt } from '../eir';
import { cName, coerce, cType, isRef, refFns, test } from './ctypes';
import { holdsAny } from './walk';
import { reprIn } from './emitState';
import { C_TYPE } from '../reprs';
import { RefEmitter } from './emitRefs';

export abstract class LoopEmitter extends RefEmitter {
    /** Statements, as C (emitFn.ts). */
    abstract stmts(list: readonly Stmt[], indent: number): void;

    /** What a write gives local `l`: an int64 local takes the int64 expression, or the double's exact value. */
    protected localValue(l: Local, value: Expr): string {
        if (this.intLocal(l.id)) return this.as(value, this.localRepr(l.id));
        return coerce(this.expr(value), value.type, l.type);
    }

    /**
     * `l = value`. In a fast copy, a guarded write to a speculated local first
     * checks the value is a whole number within ±GUARD_BOUND, never NaN or -0;
     * one that is not hands every speculated local back as a double and goes on
     * at this statement in the plain copy.
     */
    protected writeLocal(l: Local, value: Expr, st: Stmt, indent: number): void {
        if (this.spanLocals.has(l.id)) {
            this.line(indent, `${cName(l)} = ${this.span(value, false)};`);
            return;
        }
        if (isRef(l.type) && this.borrows.has(l.id)) {
            // Taken as it is held (ownership.ts): nothing to count, nothing let go of.
            this.line(indent, `${cName(l)} = ${this.borrowed(value)};`);
            return;
        }
        const rest = l.type.k === 'string' ? this.added(value, (x) => x.e === 'read' && x.place.p === 'local' && x.place.id === l.id) : null;
        if (rest && !rest.some((x) => bindsIn(x).some((b) => b.id === l.id))) {
            this.line(indent, `${cName(l)} = ${this.appended(cName(l), rest)};`);
            return;
        }
        if (isRef(l.type)) {
            // The new value first (it may be made of the old, or be the old), then the old one let go.
            const t = this.temp('s');
            // `head = { ..., next: head }`: what it held is in a field of the new one now, its count with it.
            const bare = (x: Expr): Expr => (x.e === 'as' ? bare(x.v) : x);
            const made = bare(value);
            const kept = l.type.k === 'obj' && made.e === 'object' && made.fields.some(([, v]) => { const x = bare(v); return x.e === 'read' && x.place.p === 'local' && x.place.id === l.id; });
            this.line(indent, `{ ${cType(l.type)}${t} = ${this.strOwned(value)}; ${kept ? 'es_obj_moved' : refFns(l.type).release}(${cName(l)}); ${cName(l)} = ${t}; }`);
            return;
        }
        if (!(this.spec?.guarded.has(st) && this.spec.speculated.has(l.id) && this.intLocal(l.id))) {
            this.line(indent, `${this.lname(l.id)} = ${this.localValue(l, value)};`);
            return;
        }
        const t = this.temp('t');
        // A value that changes memory (a call that writes, an array pushed) is
        // taken once, as a double: run again in the plain copy, it would change
        // memory twice. Taken as a double it is exact, so a failed guard keeps it
        // and goes on after the statement.
        const ie = this.writes(value) ? null : this.intExpr(value);
        const B = `${GUARD_BOUND}LL`;
        // The value first: the strings it makes are the statement's, declared outside the block.
        const dv = ie ? '' : coerce(this.expr(value), value.type, F64);
        this.line(indent, '{');
        if (ie) {
            this.line(indent + 1, `int64_t ${t} = ${ie};`);
            this.line(indent + 1, `if (!(${t} >= -${B} && ${t} <= ${B})) { ${this.deopt(st)} }`);
            this.line(indent + 1, `${this.lname(l.id)} = ${this.narrowTo(l.id, t)};`);
        } else {
            this.line(indent + 1, `double ${t} = ${dv};`);
            this.line(indent + 1, `if (!es_guard_whole(${t})) { ${this.deopt(st, `${cName(l)} = ${t};`)} }`);
            this.line(indent + 1, `${this.lname(l.id)} = (${C_TYPE[this.localRepr(l.id)]})${t};`);
        }
        this.line(indent, '}');
    }

    /** An int64 `t` a guard has checked, stored into local `id` as the fast copy holds it: exact (regionLoop). */
    private narrowTo(id: number, t: string): string {
        const r = this.localRepr(id);
        return r === 'i64' ? t : `(${C_TYPE[r]})${t}`;
    }

    /** Hand the shadows the loop writes back as the function holds them, and go on at `st` in the loop as written. */
    protected deopt(st: Stmt, kept?: string): string {
        // With `kept`, the statement's value is written as a double and the plain copy is taken up after it.
        const labels = kept ? this.deoptsAfter : this.deopts;
        let label = labels.get(st);
        if (!label) { label = `es_deopt${this.counters++}`; labels.set(st, label); }
        return `${[...this.handBack, ...(kept ? [kept] : []), ...this.temps.map(([t, made]) => `${made}(${t});`)].join(' ')} goto ${label};`;
    }

    /**
     * A loop, and for a counted one (loops.ts) a second copy behind a test made
     * once at its entry, whose array accesses skip their own test and index by
     * a uint32_t kept beside the counter.
     */
    protected whileLoop(s: Stmt & { s: 'while' }, indent: number): void {
        const region = !this.spec && !this.landings && this.view === this.fnFacts ? this.fnFacts?.regions.get(s) : undefined;
        if (region && !/"k":"(string|list|obj)"/.test(JSON.stringify(s.cond))) {
            this.regionLoop(s, region, indent);
            return;
        }
        if (/"k":"(string|list|obj)"/.test(JSON.stringify(s.cond))) {
            // A test that makes strings is taken inside the loop, each pass,
            // its strings released before the body can break or return.
            const c = this.temp('c');
            this.line(indent, 'while (1) {');
            this.line(indent + 1, `int ${c};`);
            this.scoped(indent + 1, () => this.line(indent + 1, `${c} = ${coerce(this.expr(s.cond), s.cond.type, BOOL)};`));
            this.line(indent + 1, `if (!${c}) break;`);
            this.stmts(s.body, indent + 1);
            this.line(indent, '}');
            return;
        }
        // Independent passes run on several threads; not inside another such
        // loop, and not where a guard's jump leaves or lands in the body: no
        // jump may cross into or out of a parallel region.
        const after = this.landingsAfter;
        const jumps = this.spec?.guarded ?? (this.landings ? { has: (x: Stmt) => this.landings!.has(x) || !!after?.has(x) } : null);
        if (this.view && !this.inParallel && !(jumps && holdsAny(s.body, jumps))) {
            const par = parallelLoop(s, (id) => this.intLocal(id), (fn) => this.unit.pure.has(fn));
            const hi = par ? this.intExpr(par.bound) : null;
            if (par && hi) {
                this.parallelFor(s, par, hi, indent);
                return;
            }
        }
        const cond = `while (${test(coerce(this.expr(s.cond), s.cond.type, BOOL))}) {`;
        // The plain copy behind a fast one is written once, as it stands: its
        // statements are where a failed guard lands.
        const room = !this.landings && this.fast.length < 3;
        // A counted loop still frees an int64-indexed access of its one test;
        // only what is proved inside already needs nothing from it.
        const inside = (index: Expr): boolean => !!this.view?.insideIndex.has(index);
        const loop = room ? countedLoop(s, inside) : null;
        if (!loop) {
            this.line(indent, cond);
            this.stmts(s.body, indent + 1);
            this.line(indent, '}');
            return;
        }
        const i = this.read({ p: 'local', id: loop.v }, F64);
        const bound = coerce(this.expr(loop.bound), loop.bound.type, F64);
        const tests = this.integerTests(loop) ?? [`es_isidx(${i})`];
        for (const [id, u] of tests.length > 1 ? [] : loop.uses) {
            const a = cName(this.local(id));
            const sum = this.termTests(u.terms, tests);
            if (u.min < 0 || sum) tests.push(u.a === 1 && !sum ? `${i} - ${num(-u.min)} >= 0.0` : `${u.a}.0 * ${i}${sum} + ${num(u.min)} >= 0.0`);
            // The last pass's i is below the bound (`<`) or at most it, and whole: with a above 1 that is what is tested.
            const last = loop.op === '<' ? `(ceil(${bound}) - 1.0)` : `floor(${bound})`;
            tests.push(u.a === 1 && !sum ? `${u.max === 0 ? `(${bound})` : `(${bound}) + ${num(u.max)}`} ${loop.op === '<' ? '<=' : '<'} (double)${a}_len`
                : `${u.a}.0 * ${last}${sum} + ${num(u.max)} < (double)${a}_len`);
        }
        // An int64 counter indexes as it is: one induction variable, which a
        // vectorising compiler follows; a double one gets a uint32_t beside it.
        const own = this.intLocal(loop.v);
        const k = own ? this.lname(loop.v) : `${cName(this.local(loop.v))}_k${this.counters++}`;
        this.line(indent, `if (${tests.join(' && ')}) {`);
        if (!own) this.line(indent + 1, `uint32_t ${k} = (uint32_t)${i};`);
        this.line(indent + 1, cond);
        this.fast.push({ v: loop.v, k, own, arrays: new Set(loop.uses.keys()), at: loop.at });
        this.stmts(s.body, indent + 2);
        this.fast.pop();
        this.line(indent + 1, '}');
        this.line(indent, '} else {');
        this.line(indent + 1, cond);
        this.stmts(s.body, indent + 2);
        this.line(indent + 1, '}');
        this.line(indent, '}');
    }

    /**
     * The entry tests in int64 where the counter, the bound and every term are held as integers: what a loop of a
     * few passes, entered often, can afford. Each value is first held within 2^32, so no product overflows. Else null.
     */
    protected integerTests(loop: CountedLoop): string[] | null {
        const wide = (x: string | null): string | null => (x === null ? null : `es_w64(${x})`);
        const [k, b] = [this.intLocal(loop.v) ? wide(this.lname(loop.v)) : null, wide(this.intExpr(loop.bound))];
        const uses = [...loop.uses];
        const terms = new Map(uses.flatMap(([, u]) => u.terms).map((t) => [t.e, wide(this.intExpr(t.e))] as const));
        if (!k || !b || [...terms.values()].some((t) => t === null)) return null;
        const small = (x: string): string => `${x} >= -4294967296LL && ${x} <= 4294967296LL`;
        const tests = [`${k} >= 0`, `${k} <= 4294967295LL`, small(b), ...[...terms.values()].map((t) => small(t!))];
        const last = loop.op === '<' ? `(${b} - 1LL)` : `${b}`;
        for (const [id, u] of uses) {
            const sum = u.terms.map((t) => ` + ${t.k}LL * ${terms.get(t.e)!}`).join('');
            if (u.min < 0 || sum) tests.push(`${u.a}LL * ${k}${sum} + ${u.min}LL >= 0`);
            tests.push(`${u.a}LL * ${last}${sum} + ${u.max}LL < es_w64(${cName(this.local(id))}_len)`);
        }
        return tests;
    }

    /** Tests that each term is whole and within 2^32, pushed on `tests`; their sum as a double, ` + ...`, or ''. */
    protected termTests(terms: readonly Term[], tests: string[]): string {
        return terms.map((t) => {
            const d = coerce(this.expr(t.e), t.e.type, F64);
            tests.push(`es_guard_whole(${d})`, `${d} >= -4294967296.0`, `${d} <= 4294967296.0`);
            return ` + ${t.k}.0 * ${d}`;
        }).join('');
    }

    /**
     * A region (facts.ts): behind its entry checks, a fast copy under the region's facts and their plan of locals,
     * where each local held otherwise than the function holds it has a variable of its own, taken in at the entry and
     * handed back at the end or at a failed guard, which goes on at its statement in the loop as written (the other
     * branch).
     */
    protected regionLoop(s: Stmt & { s: 'while' }, region: Region, indent: number): void {
        const [outer, plain] = [this.view, this.held];
        const fast = this.planFor!(region);
        const numbers = [...this.byId.values()].filter((l) => l.type.k === 'f64' && this.rawOf(l.id) === undefined);
        const shadows = numbers.filter((l) => reprIn(plain, outer, l.id) !== reprIn(fast, region, l.id));
        const checks = [...region.speculated].filter((id) => this.rawOf(id) === undefined).map((id) => `es_guard_whole(${cName(this.local(id))})`);
        // What the loop only reads is checked within its box on each side it may pass, as the function holds it.
        for (const [id, box] of region.narrowed) {
            const [x, r] = [cName(this.local(id)), this.fnFacts?.localRange(id)];
            const d = reprIn(plain, outer, id) === 'f64';
            if (!r || r.lo < box.lo) checks.push(`${x} >= ${d ? `${box.lo}.0` : box.lo === -(2 ** 31) ? '(-2147483647LL - 1LL)' : `${box.lo}LL`}`);
            if (!r || r.hi > box.hi) checks.push(`${x} <= ${box.hi}${d ? '.0' : 'LL'}`);
        }
        const [deopts, after] = [new Map(this.deopts), new Map(this.deoptsAfter)];
        this.deopts.clear();
        this.deoptsAfter.clear();
        this.line(indent, `if (${checks.join(' && ') || '1'}) {`);
        // Each value a shadow takes in is one the region's facts hold it in: the checks made it so.
        const taken = this.lines.length;
        for (const l of shadows) {
            const type = C_TYPE[reprIn(fast, region, l.id)];
            this.line(indent + 1, `${type} ${cName(l)}_s = (${type})${cName(l)};`);
        }
        const handBack = shadows.filter((l) => region.written.has(l.id))
            .map((l) => `${cName(l)} = (${C_TYPE[reprIn(plain, outer, l.id)]})${cName(l)}_s;`);
        const was = [this.shadows, this.handBack] as const;
        // A throw to a `catch` around the loop hands back what the handler may read; one that leaves the function need not.
        const [handler, back] = [this.handler, this.temp('back')];
        const caught = handler !== 'es_unwind' && handBack.length > 0;
        if (caught) this.handler = back;
        this.outside = new Set(this.ends.keys());
        [this.spec, this.view, this.held, this.shadows, this.handBack] = [region, region, fast, new Set(shadows.map((l) => l.id)), handBack];
        this.whileLoop(s, indent + 1);
        for (const line of handBack) this.line(indent + 1, line);
        // One whose every read came to a constant is not taken in.
        const body = this.lines.slice(taken + shadows.length).join('\n');
        for (let k = shadows.length - 1; k >= 0; k--) if (!new RegExp(`\\b${cName(shadows[k]!)}_s\\b`).test(body)) this.lines.splice(taken + k, 1);
        [this.spec, this.view, this.held, this.shadows, this.handBack] = [null, outer, plain, ...was];
        this.handler = handler;
        this.outside = null;
        if (caught && this.lines.slice(taken).some((l) => l.includes(`goto ${back};`))) this.line(indent + 1, `if (0) { ${back}: ${handBack.join(' ')} goto ${handler}; }`);
        this.line(indent, '} else {');
        this.landings = new Map(this.deopts);
        this.landingsAfter = new Map(this.deoptsAfter);
        this.whileLoop(s, indent + 1);
        this.landings = null;
        this.landingsAfter = null;
        this.line(indent, '}');
        for (const [k, v] of deopts) this.deopts.set(k, v);
        for (const [k, v] of after) this.deoptsAfter.set(k, v);
    }

    /**
     * A loop whose passes are independent (parallel.ts) as an OpenMP loop over
     * the same counts, when it has passes enough and none of the arrays it
     * writes shares memory with another it touches; otherwise as written. The
     * counter ends where the loop as written leaves it.
     */
    protected parallelFor(s: Stmt & { s: 'while' }, par: ParallelLoop, hi: string, indent: number): void {
        const n = this.counters++;
        const v = this.lname(par.v);
        const [lo, top, i] = [`eslo${n}`, `eshi${n}`, `esi${n}`];
        const arrays = (id: number): string => cName(this.local(id));
        const disjoint: string[] = [];
        for (const w of par.writes.keys()) {
            for (const x of new Set([...par.writes.keys(), ...par.reads])) {
                if (x === w || (par.writes.has(x) && x < w)) continue;
                const [a, b] = [arrays(w), arrays(x)];
                disjoint.push(`es_disjoint(${a}, (size_t)${a}_len * sizeof *${a}, ${b}, (size_t)${b}_len * sizeof *${b})`);
            }
        }
        // The accesses a counted loop would test at its entry, tested here once
        // for the whole range: inside, the passes index by their own counter.
        const counted = countedLoop(s, (index) => !!this.view?.insideIndex.has(index));
        const ranges: string[] = [];
        if (counted) {
            // Every pass's lowest index is in the array too: a loop may start below 0 (for (i = -6; ...)).
            for (const [id, u] of counted.uses) {
                const sum = this.termTests(u.terms, ranges);
                ranges.push(`${u.a}.0 * (double)${lo}${sum} + ${num(u.min)} >= 0.0`, `${u.a}.0 * (double)(${top} - 1LL)${sum} + ${num(u.max)} < (double)${arrays(id)}_len`);
            }
        }
        const min = par.nested ? 'ES_PARALLEL_MIN_NESTED' : 'ES_PARALLEL_MIN';
        const privates = [...par.privates].map((id) => this.lname(id));
        this.line(indent, '{');
        this.line(indent + 1, `int64_t ${lo} = ${v};`);
        this.line(indent + 1, `int64_t ${top} = ${hi}${par.op === '<=' ? ' + 1LL' : ''};`);
        this.line(indent + 1, `if (${[`${top} - ${lo} >= ${min}`, ...disjoint, ...ranges].join(' && ')}) {`);
        this.lines.push('#ifdef _OPENMP');
        this.lines.push(`#pragma omp parallel for schedule(static) private(${privates.join(', ')})`);
        this.lines.push('#endif');
        this.line(indent + 2, `for (int64_t ${i} = ${lo}; ${i} < ${top}; ${i}++) {`);
        this.line(indent + 3, `${v} = ${i};`);
        this.inParallel = true;
        if (counted) this.fast.push({ v: par.v, k: i, own: true, arrays: new Set(counted.uses.keys()), at: counted.at });
        this.stmts(s.body.slice(0, -1), indent + 3);
        if (counted) this.fast.pop();
        this.inParallel = false;
        this.line(indent + 2, '}');
        this.line(indent + 2, `${v} = ${top} > ${lo} ? ${top} : ${lo};`);
        this.line(indent + 1, '} else {');
        // As written: the same loop, with what the serial emitter does for it.
        this.inParallel = true;
        this.whileLoop(s, indent + 2);
        this.inParallel = false;
        this.line(indent + 1, '}');
        this.line(indent, '}');
    }
}
