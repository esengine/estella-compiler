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
 *          One of objects is taken as well, where it only reads their fields and makes new ones: its own part of a
 *          statement is then all that could tell when it ran, so the rest must write nothing, and where the module
 *          catches what is thrown, nothing before it may throw. What it makes that nothing holds is then no object at all (scalars.ts).
 *
 *          The interpreters run the functions as they were lowered: the differential checks this pass as it does the C.
 */
import { bindsIn, bodiesOf, BOOL, partsOf, type EirFn, type Expr, type Local, type Place, type Stmt } from './eir';

/** The most a function taken into others has, in expressions; and the most taken into one. */
const SMALL = 300;
const SMALL_OF_OBJECTS = 120;
const ROOM = 2400;

const plainType = (t: Local['type']): boolean => t.k === 'f64' || t.k === 'bool';
const takenType = (t: Local['type']): boolean => plainType(t) || t.k === 'obj';

/** What an expression is, asked of all its parts: how many, and whether it is of numbers alone, and reads an array. `objects`: it reads one's field or makes one, so it may throw, and what it reads may be written. */
interface Kind { size: number; pure: boolean; loads: boolean; objects: boolean }
function look(e: Expr, out: Kind): void {
    out.size++;
    switch (e.e) {
        case 'const': if (typeof e.value !== 'number' && typeof e.value !== 'boolean') out.pure = false; break;
        case 'read': if (e.place.p !== 'local') out.pure = false; break;
        case 'oop': if (e.op === 'set') out.pure = false; out.objects = true; break;
        case 'object': case 'needs': out.objects = true; break;
        case 'nil': break;
        case 'index': case 'len': if (e.arr.p !== 'local') out.pure = false; out.loads = true; break;
        case 'call': if (e.target.k !== 'math') out.pure = false; break;
        case 'bin': case 'logic': case 'neg': case 'not': case 'select': case 'as': case 'isnil': case 'nileq': break;
        default: out.pure = false; break;
    }
    if (e.type.k === 'obj') out.objects = true;
    else if (!plainType(e.type)) out.pure = false;
    for (const p of partsOf(e)) look(p, out);
}

const kindOf = (e: Expr): Kind => { const k: Kind = { size: 0, pure: true, loads: false, objects: false }; look(e, k); return { ...k, pure: k.pure && !k.objects }; };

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
    if (f.host || !takenType(f.ret) || !f.params.every((p) => takenType(p.type) || p.type.k === 'array') || !f.locals.every((l) => takenType(l.type))) return null;
    const k: Kind = { size: 0, pure: true, loads: false, objects: false };
    return takes(f.body, k) && k.pure && k.size <= (k.objects ? SMALL_OF_OBJECTS : SMALL) ? k : null;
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
/** Whether anything in `e` may write or be seen to run, though it may throw: what an array or a field is read before must not. */
function quiet(e: Expr, taken: ReadonlyMap<string, Kind>): boolean {
    if (e.e === 'call' && e.target.k === 'fn' && !taken.has(e.target.name)) return false;
    const still = reading(e) || (e.e === 'oop' && e.op !== 'set') || e.e === 'object' || e.e === 'needs' || (e.e === 'lop' && (e.op === 'get' || e.op === 'at' || e.op === 'length'));
    if (!still && ['lop', 'cop', 'oop', 'bop', 'host', 'object', 'needs'].includes(e.e)) return false;
    return partsOf(e).every((p) => quiet(p, taken));
}
/** Whether `e` itself, its parts aside, may throw. */
const throwing = (e: Expr): boolean => (e.e === 'oop' && e.op !== 'same') || e.e === 'needs' || e.e === 'strop' || e.e === 'lop' || e.e === 'cop' || e.e === 'bop' || e.e === 'host' || (e.e === 'call' && e.target.k === 'fn');

/** What a statement does last of all, once its parts are worked out: a field, an element or a push of `e`'s own. */
const lastly = (e: Expr): boolean => (e.e === 'oop' && e.op === 'set') || (e.e === 'lop' && (e.op === 'set' || e.op === 'push'));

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
    /** Whether something evaluated before what is at hand may throw, where the module catches: nothing that may is put before it. */
    private risky = false;
    /** Whether a call was written in place. */
    changed = false;

    constructor(private readonly fns: ReadonlyMap<string, EirFn>, private readonly taken: ReadonlyMap<string, Kind>, f: EirFn, private readonly catches: boolean) {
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
        this.still = es.flatMap((e) => (lastly(e) ? partsOf(e) : [e])).every((e) => quiet(e, this.taken));
        this.always = true;
        this.risky = false;
        return run();
    }

    private around(es: readonly Expr[], made: (es: readonly Expr[]) => Stmt): Stmt[] {
        const outer = this.before;
        this.before = [];
        const out = this.open(es, () => es.map((e) => this.expr(e)));
        const first = this.before;
        this.before = outer;
        return settled(first, out, made);
    }

    private expr(e: Expr): Expr {
        const { always, risky } = this;
        const x = mapParts(e, (p) => {
            this.always = always && !((e.e === 'select' && p !== e.cond) || (e.e === 'logic' && p !== e.l));
            const out = this.expr(p);
            this.always = always;
            return out;
        });
        this.risky ||= this.catches && throwing(e);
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
        // What reads an object, or is given what does, runs before the rest of its statement: all of it must be still.
        const early = always && this.still && !risky;
        const ready = given.every((a, i) => (args[i] === null ? a.e === 'read' && a.place.p === 'local'
            : (args[i]!.pure ? !args[i]!.loads || this.still : early && bindsIn(a).length === 0) && !readsAny(a, this.bound)));
        if (!ready || (kind.loads && !this.still) || (kind.objects && !early)) return x;
        this.room -= kind.size;
        this.changed = true;
        // What it was given is worked out before what comes next, and so is all it does.
        this.risky = risky;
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
            // A constant, an array, or an object by its name, is itself; any other is worked out once.
            if (p.type.k === 'array' || ((a.e === 'const' || (p.type.k === 'obj' && named(a))) && !written.has(p.id))) { as.set(p.id, a); return; }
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
            const value = expr(last.value!);
            if (f.ret.k !== 'obj' || named(value)) return value;
            const l = this.local({ id: 0, name: 'made', type: f.ret });
            this.before.push({ s: 'let', id: l.id, value });
            return read(l);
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
        // An object is one from the first: every way through gives one.
        if (f.ret.k !== 'obj') this.before.push({ s: 'let', id: answer.id, value: f.ret.k === 'bool' ? { e: 'const', value: false, type: f.ret } : { e: 'const', value: 0, type: f.ret } });
        this.before.push(...ended(f.body));
        return read(answer);
    }
}

/** An object by the name of a local that holds it. */
const named = (e: Expr): boolean => (e.e === 'as' ? named(e.v) : e.e === 'read' && e.place.p === 'local');

/** `made(out)` after `first`: a new object `first` ends by naming, for `out` to take straight away, is given as it is. */
function settled(first: readonly Stmt[], out: readonly Expr[], made: (es: readonly Expr[]) => Stmt): Stmt[] {
    const last = first[first.length - 1];
    if (last?.s !== 'let' || last.value.e !== 'object') return [...first, made(out)];
    const count = (e: Expr): number => (e.e === 'read' && e.place.p === 'local' && e.place.id === last.id ? 1 : partsOf(e).reduce((n, p) => n + count(p), 0));
    if (out.reduce((n, e) => n + count(e), 0) !== 1) return [...first, made(out)];
    let given = false;
    const give = (e: Expr): Expr => {
        if (e.e === 'as') return { ...e, v: give(e.v) };
        if (count(e) === 0 || e.e !== 'read') return e;
        given = true;
        return last.value;
    };
    const end = out[out.length - 1]!;
    const now = [...out.slice(0, -1), lastly(end) && end.e !== 'read' ? { ...end, args: (end as Expr & { e: 'oop' }).args.map((a, k, all) => (k === all.length - 1 ? give(a) : a)) } as Expr : give(end)];
    return given ? [...first.slice(0, -1), made(now)] : [...first, made(out)];
}

const readsAny = (e: Expr, ids: ReadonlySet<number>): boolean => ids.size > 0 && ((e.e === 'read' && e.place.p === 'local' && ids.has(e.place.id)) || partsOf(e).some((p) => readsAny(p, ids)));

/** `fns` with each small function of numbers written where it is called, one of those within another first. */
export function inlineFns(fns: ReadonlyMap<string, EirFn>): Map<string, EirFn> {
    const out = new Map(fns);
    const taken = new Map<string, Kind>();
    const catches = [...fns.values()].some((f) => JSON.stringify(f.body).includes('"s":"try"'));
    // One that calls only what is taken is itself of numbers alone once those are written in it: a round for each depth.
    for (let round = 0; round < 6; round++) {
        let more = false;
        for (const [name, f] of out) { if (taken.has(name)) continue; const k = takenOf(f); if (k) { taken.set(name, k); more = true; } }
        if (!more) break;
        for (const [name, f] of out) {
            if (f.host || !JSON.stringify(f.body).includes('"k":"fn"')) continue;
            const t = new Taker(out, taken, f, catches);
            const body = t.list(f.body);
            if (t.changed) out.set(name, { ...f, body, locals: [...f.locals, ...t.locals] });
        }
    }
    return out;
}
