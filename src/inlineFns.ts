// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    inlineFns.ts
 * @brief   Calls of a module's small functions of numbers become what those do, before the C is written.
 *
 * @details A call hands its numbers over as doubles, so `h = step(h, i)` of two functions of whole numbers makes each a
 *          double and an integer again, pass after pass. Written where it is called, the analyses see one function: the
 *          numbers stay the integers they are (reprs.ts), and what the caller knows of an argument the body knows too.
 *
 *          Only what works out a number from numbers is taken: no loop, no write, nothing that may throw or be seen to
 *          run. So it may run before the statement it is part of, and where the call was in an arm not taken. What it
 *          reads of a typed array is read early, so only in a statement that writes nothing first.
 *
 *          The interpreters run the functions as they were lowered: the differential checks this pass as it does the C.
 */
import { bindsIn, bodiesOf, BOOL, partsOf, type EirFn, type Expr, type Local, type Place, type Stmt } from './eir';

/** The most a function taken into others has, in expressions; and the most taken into one. */
const SMALL = 300;
const ROOM = 2400;

const plainType = (t: Local['type']): boolean => t.k === 'f64' || t.k === 'bool';

/** What an expression is, asked of all its parts: how many, and whether it is of numbers alone, and reads an array. */
interface Kind { size: number; pure: boolean; loads: boolean }
function look(e: Expr, out: Kind): void {
    out.size++;
    switch (e.e) {
        case 'const': if (typeof e.value !== 'number' && typeof e.value !== 'boolean') out.pure = false; break;
        case 'read': if (e.place.p !== 'local' || !plainType(e.type)) out.pure = false; break;
        case 'index': case 'len': if (e.arr.p !== 'local') out.pure = false; out.loads = true; break;
        case 'call': if (e.target.k !== 'math') out.pure = false; break;
        case 'bin': case 'logic': case 'neg': case 'not': case 'select': case 'as': case 'isnil': case 'nileq': break;
        default: out.pure = false; break;
    }
    if (!plainType(e.type)) out.pure = false;
    for (const p of partsOf(e)) look(p, out);
}

const kindOf = (e: Expr): Kind => { const k: Kind = { size: 0, pure: true, loads: false }; look(e, k); return k; };

/** Whether every path through `list` ends in a return, with nothing but numbers worked out on the way. */
function takes(list: readonly Stmt[], k: Kind): boolean {
    for (const [i, s] of list.entries()) {
        k.size++;
        if (s.s === 'let') look(s.value, k);
        else if (s.s === 'assign' && s.target.p === 'local') look(s.value, k);
        else if (s.s === 'return') { if (!s.value) return false; look(s.value, k); return true; }
        else if (s.s === 'if') {
            look(s.cond, k);
            const rest = list.slice(i + 1);
            if (returns(s.then) || returns(s.otherwise)) return takes(returns(s.then) ? s.then : [...s.then, ...rest], k) && takes(returns(s.otherwise) ? s.otherwise : [...s.otherwise, ...rest], k);
            if (!steps(s.then, k) || !steps(s.otherwise, k)) return false;
        } else return false;
        if (!k.pure || k.size > SMALL) return false;
    }
    return false;
}

/** Whether `list` only works out numbers and gives them to locals. */
const steps = (list: readonly Stmt[], k: Kind): boolean => list.every((s) => {
    k.size++;
    if (s.s === 'let' || (s.s === 'assign' && s.target.p === 'local')) { look((s as { value: Expr }).value, k); return k.pure; }
    if (s.s !== 'if') return false;
    look(s.cond, k);
    return steps(s.then, k) && steps(s.otherwise, k);
});
const returns = (list: readonly Stmt[]): boolean => list.some((s) => s.s === 'return' || (s.s === 'if' && returns(s.then) && returns(s.otherwise)));

/** What `f` is if it may be taken where it is called, or null. */
function takenOf(f: EirFn): Kind | null {
    if (f.host || !plainType(f.ret) || !f.params.every((p) => plainType(p.type) || p.type.k === 'array') || !f.locals.every((l) => plainType(l.type))) return null;
    const k: Kind = { size: 0, pure: true, loads: false };
    return takes(f.body, k) && k.pure && k.size <= SMALL ? k : null;
}

/** An expression rebuilt with each of its parts given by `to`. */
export function mapParts(e: Expr, to: (x: Expr) => Expr): Expr {
    switch (e.e) {
        case 'bin': case 'logic': case 'nileq': return { ...e, l: to(e.l), r: to(e.r) };
        case 'neg': case 'not': case 'as': case 'isnil': case 'needs': case 'view': case 'cast': case 'mix': case 'pick': case 'is': return { ...e, v: to(e.v) };
        case 'select': return { ...e, cond: to(e.cond), then: to(e.then), otherwise: to(e.otherwise) };
        case 'index': return { ...e, index: to(e.index) };
        case 'call': case 'strop': case 'lop': case 'cop': case 'oop': case 'bop': case 'mop': case 'host': return { ...e, args: e.args.map(to) };
        case 'object': return { ...e, fields: e.fields.map(([n, v]) => [n, to(v)] as const) };
        case 'seq': return { ...e, first: to(e.first), body: to(e.body) };
        case 'bind': return { ...e, v: to(e.v), body: to(e.body) };
        default: return e;
    }
}

/** A number read of a string or an array of numbers: it writes nothing, though it may throw where there is none. */
const reading = (e: Expr): boolean => e.type.k === 'f64' && !e.type.nil && ((e.e === 'strop' && (e.op === 'length' || e.op === 'charCodeAt')) || (e.e === 'lop' && (e.op === 'get' || e.op === 'length')));
/** Whether `e` works out a number, but for such readings of what locals hold. */
const readable = (e: Expr): boolean => (reading(e) ? partsOf(e).every((p) => (p.e === 'read' && p.place.p === 'local') || readable(p)) : kindOfOne(e) && partsOf(e).every(readable));
const kindOfOne = (e: Expr): boolean => ['const', 'bin', 'neg'].includes(e.e) || (e.e === 'read' && e.place.p === 'local') || (e.e === 'call' && e.target.k === 'math');

/** Whether anything in `e` may write, throw or be seen to run: what an array is read before must not. */
function quiet(e: Expr, taken: ReadonlyMap<string, Kind>): boolean {
    if (e.e === 'call' && e.target.k === 'fn' && !taken.has(e.target.name)) return false;
    if (reading(e)) return partsOf(e).every((p) => quiet(p, taken));
    if (['lop', 'cop', 'oop', 'bop', 'host', 'object', 'needs'].includes(e.e)) return false;
    return partsOf(e).every((p) => quiet(p, taken));
}

/** `f` called with nothing for the parameters `none` says: what it does then, or null where a parameter is given a value in it. */
function without(f: EirFn, none: ReadonlyMap<number, Expr>): EirFn | null {
    let given = false;
    const expr = (e: Expr): Expr => {
        if (e.e === 'read' && e.place.p === 'local' && none.has(e.place.id)) return none.get(e.place.id)!;
        const x = mapParts(e, expr);
        const is = (v: boolean): Expr => ({ e: 'const', value: v, type: BOOL });
        const said = (v: Expr): boolean | null => (v.e === 'const' && typeof v.value === 'boolean' ? v.value : null);
        if (x.e === 'isnil' && x.v.e === 'nil') return is((x.v.which & x.which) !== 0);
        if (x.e === 'not' && said(x.v) !== null) return is(!said(x.v));
        if (x.e === 'logic' && said(x.l) !== null) return said(x.l) === (x.op === '&&') ? x.r : x.l;
        if (x.e === 'select' && said(x.cond) !== null) return said(x.cond) ? x.then : x.otherwise;
        return x;
    };
    const list = (stmts: readonly Stmt[]): Stmt[] => stmts.flatMap((s): Stmt[] => {
        switch (s.s) {
            case 'let': return [{ ...s, value: expr(s.value) }];
            case 'assign': if (s.target.p === 'local' && none.has(s.target.id)) given = true; return [{ ...s, value: expr(s.value) }];
            case 'return': return [s.value ? { ...s, value: expr(s.value) } : s];
            case 'if': {
                const cond = expr(s.cond);
                if (cond.e === 'const') return list(cond.value ? s.then : s.otherwise);
                return [{ ...s, cond, then: list(s.then), otherwise: list(s.otherwise) }];
            }
            default: given = true; return [s];
        }
    });
    const body = list(f.body);
    if (given) return null;
    const used = new Set<number>();
    const note = (e: Expr): void => { if (e.e === 'read' && e.place.p === 'local') used.add(e.place.id); partsOf(e).forEach(note); };
    const each = (stmts: readonly Stmt[]): void => stmts.forEach((s) => {
        if (s.s === 'let') used.add(s.id);
        if (s.s === 'let' || s.s === 'assign' || (s.s === 'return' && s.value)) note((s as { value: Expr }).value);
        if (s.s === 'if') note(s.cond);
        bodiesOf(s).forEach(each);
    });
    each(body);
    return { ...f, body, params: f.params.filter((p) => !none.has(p.id)), locals: f.locals.filter((l) => used.has(l.id)) };
}

class Taker {
    readonly locals: Local[] = [];
    private next: number;
    private before: Stmt[] = [];
    private room = ROOM;
    /** The locals the statement at hand gives a value on the way: what reads one is not to run before it. */
    private bound: ReadonlySet<number> = new Set();
    private still = false;
    /** Whether what is at hand runs whenever its statement does. */
    private always = true;

    constructor(private readonly fns: ReadonlyMap<string, EirFn>, private readonly taken: ReadonlyMap<string, Kind>, f: EirFn) {
        this.next = Math.max(-1, ...[...f.params, ...f.locals].map((l) => l.id)) + 1;
    }

    list(stmts: readonly Stmt[]): Stmt[] { return stmts.flatMap((s) => this.stmt(s)); }

    /** `s` with its own expressions rebuilt, after what they need run first. */
    private stmt(s: Stmt): Stmt[] {
        switch (s.s) {
            case 'let': case 'assign': case 'do': case 'throw': return this.around([s.value], ([value]) => ({ ...s, value: value! }));
            case 'return': return s.value ? this.around([s.value], ([value]) => ({ ...s, value: value! })) : [s];
            case 'store': return this.around([s.index, s.value], ([index, value]) => ({ ...s, index: index!, value: value! }));
            case 'if': return this.around([s.cond], ([cond]) => ({ ...s, cond: cond!, then: this.list(s.then), otherwise: this.list(s.otherwise) }));
            case 'while': {
                const kept = this.before;
                this.before = [];
                const cond = this.open([s.cond], () => this.expr(s.cond));
                const { before } = this;
                this.before = kept;
                const body = this.list(s.body);
                if (before.length === 0) return [{ ...s, cond, body }];
                // What the test needs is worked out for each.
                return [{ s: 'while', cond: { e: 'const', value: true, type: BOOL }, body: [...before, { s: 'if', cond: { e: 'not', v: cond, type: BOOL }, then: [{ s: 'break' }], otherwise: [] }, ...body] }];
            }
            case 'try': return [{ ...s, body: this.list(s.body), handler: this.list(s.handler) }];
            case 'block': return [{ ...s, body: this.list(s.body) }];
            default: return [s];
        }
    }

    private open<T>(es: readonly Expr[], run: () => T): T {
        this.bound = new Set(es.flatMap((e) => bindsIn(e).map((b) => b.id)));
        this.still = es.every((e) => quiet(e, this.taken));
        this.always = true;
        return run();
    }

    private around(es: readonly Expr[], made: (es: readonly Expr[]) => Stmt): Stmt[] {
        const outer = this.before;
        this.before = [];
        const out = this.open(es, () => es.map((e) => this.expr(e)));
        const first = this.before;
        this.before = outer;
        return [...first, made(out)];
    }

    private expr(e: Expr): Expr {
        const { always } = this;
        const x = mapParts(e, (p) => {
            this.always = always && !((e.e === 'select' && p !== e.cond) || (e.e === 'logic' && p !== e.l));
            const out = this.expr(p);
            this.always = always;
            return out;
        });
        if (x.e !== 'call' || x.target.k !== 'fn') return x;
        let f = this.fns.get(x.target.name);
        if (!f) return x;
        let kind = this.taken.get(x.target.name) ?? null;
        let given = x.args;
        if (!kind && !f.host && given.some((a) => a.e === 'nil')) {
            // Left out what it may be given, it may be of numbers alone.
            const none = new Map(f.params.flatMap((p, i) => (given[i]!.e === 'nil' ? [[p.id, given[i]!] as const] : [])));
            const less = without(f, none);
            if (!less) return x;
            given = given.filter((a) => a.e !== 'nil');
            f = less;
            kind = takenOf(less);
        }
        if (!kind || kind.size > this.room) return x;
        const to = f;
        const args = given.map((a, i) => (to.params[i]!.type.k === 'array' ? null : kindOf(a)));
        const ready = given.every((a, i) => (args[i] === null ? a.e === 'read' && a.place.p === 'local'
            : (args[i]!.pure ? !args[i]!.loads || this.still : always && this.still && readable(a)) && !readsAny(a, this.bound)));
        if (!ready || (kind.loads && !this.still)) return x;
        this.room -= kind.size;
        return this.take(to, given);
    }

    private local(l: Local): Local {
        const own: Local = { id: this.next++, name: l.name, type: l.type };
        this.locals.push(own);
        return own;
    }

    private take(f: EirFn, args: readonly Expr[]): Expr {
        const as = new Map<number, Expr>();
        const own = new Map<number, number>();
        const read = (l: Local): Expr => ({ e: 'read', place: { p: 'local', id: l.id }, type: l.type });
        const written = new Set<number>();
        const scan = (list: readonly Stmt[]): void => list.forEach((s) => { if (s.s === 'assign' && s.target.p === 'local') written.add(s.target.id); bodiesOf(s).forEach(scan); });
        scan(f.body);
        f.params.forEach((p, i) => {
            const a = args[i]!;
            // A constant, or an array, is itself; any other is worked out once.
            if (p.type.k === 'array' || (a.e === 'const' && !written.has(p.id))) { as.set(p.id, a); return; }
            const l = this.local(p);
            this.before.push({ s: 'let', id: l.id, value: a });
            as.set(p.id, read(l));
            own.set(p.id, l.id);
        });
        for (const l of f.locals) { const x = this.local(l); as.set(l.id, read(x)); own.set(l.id, x.id); }
        const place = (p: Place): Place => (p.p === 'local' ? (as.get(p.id) as Expr & { e: 'read' }).place : p);
        const expr = (e: Expr): Expr => (e.e === 'read' && e.place.p === 'local' ? as.get(e.place.id)!
            : e.e === 'index' ? { ...e, arr: place(e.arr), index: expr(e.index) } : e.e === 'len' ? { ...e, arr: place(e.arr) } : mapParts(e, expr));
        const given = (s: Stmt): Stmt => (s.s === 'let' ? { ...s, id: own.get(s.id)!, value: expr(s.value) }
            : s.s === 'assign' ? { ...s, target: { p: 'local', id: own.get((s.target as { id: number }).id)! }, value: expr(s.value) }
                : { ...(s as Stmt & { s: 'if' }), cond: expr((s as Stmt & { s: 'if' }).cond), then: (s as Stmt & { s: 'if' }).then.map(given), otherwise: (s as Stmt & { s: 'if' }).otherwise.map(given) });
        const last = f.body[f.body.length - 1]!;
        if (last.s === 'return' && !f.body.slice(0, -1).some((s) => s.s === 'if' && (returns(s.then) || returns(s.otherwise)))) {
            this.before.push(...f.body.slice(0, -1).map(given));
            return expr(last.value!);
        }
        const answer = this.local({ id: 0, name: 'answer', type: f.ret });
        const ended = (list: readonly Stmt[]): Stmt[] => {
            const out: Stmt[] = [];
            for (const [i, s] of list.entries()) {
                if (s.s === 'return') { out.push({ s: 'assign', target: { p: 'local', id: answer.id }, value: expr(s.value!) }); return out; }
                if (s.s === 'if' && (returns(s.then) || returns(s.otherwise))) {
                    const rest = list.slice(i + 1);
                    out.push({ s: 'if', cond: expr(s.cond), then: ended(returns(s.then) ? s.then : [...s.then, ...rest]), otherwise: ended(returns(s.otherwise) ? s.otherwise : [...s.otherwise, ...rest]) });
                    return out;
                }
                out.push(given(s));
            }
            return out;
        };
        this.before.push({ s: 'let', id: answer.id, value: f.ret.k === 'bool' ? { e: 'const', value: false, type: f.ret } : { e: 'const', value: 0, type: f.ret } }, ...ended(f.body));
        return read(answer);
    }
}

const readsAny = (e: Expr, ids: ReadonlySet<number>): boolean => ids.size > 0 && ((e.e === 'read' && e.place.p === 'local' && ids.has(e.place.id)) || partsOf(e).some((p) => readsAny(p, ids)));

/** `fns` with each small function of numbers written where it is called, one of those within another first. */
export function inlineFns(fns: ReadonlyMap<string, EirFn>): Map<string, EirFn> {
    const out = new Map(fns);
    const taken = new Map<string, Kind>();
    // One that calls only what is taken is itself of numbers alone once those are written in it: a round for each depth.
    for (let round = 0; round < 6; round++) {
        let more = false;
        for (const [name, f] of out) { if (taken.has(name)) continue; const k = takenOf(f); if (k) { taken.set(name, k); more = true; } }
        if (!more) break;
        for (const [name, f] of out) {
            if (f.host || !JSON.stringify(f.body).includes('"k":"fn"')) continue;
            const t = new Taker(out, taken, f);
            const body = t.list(f.body);
            if (t.locals.length > 0 || body.length !== f.body.length) out.set(name, { ...f, body, locals: [...f.locals, ...t.locals] });
        }
    }
    return out;
}
