// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    inline.ts
 * @brief   The first EIR -> EIR pass: calls to pure functions become their bodies.
 *
 * @details A helper called once per row must not still be a call by the time the
 *          backend sees it — copy elimination and archetype specialisation need
 *          the body visible, and a call boundary hides it.
 *
 *          It is a PASS, not something the frontend does, and that is the point.
 *          The frontend lowers faithfully; every optimisation after it is an
 *          EIR -> EIR function whose result the differential re-checks against
 *          node. Stage 3's copy-elimination and archetype specialisation are the
 *          same shape, so this is where that discipline starts.
 *
 *          Arguments are bound to `let` temporaries hoisted before the statement
 *          rather than substituted into the body. Substituting would duplicate an
 *          argument once per use — `clamp`'s `v` appears three times — and while
 *          that is safe here (subset expressions are pure), it is work the C
 *          compiler would then have to undo.
 */
import { bodiesOf, bindsIn, BOOL, partsOf, type EirFn, type EirModule, type EirSystem, type Expr, type Local, type Place, type Stmt } from './eir';

function walkExprs(stmts: readonly Stmt[], visit: (e: Expr) => void): void {
    const expr = (e: Expr): void => {
        visit(e);
        switch (e.e) {
            case 'bin': case 'logic': expr(e.l); expr(e.r); break;
            case 'neg': case 'not': expr(e.v); break;
            case 'select': expr(e.cond); expr(e.then); expr(e.otherwise); break;
            case 'as': case 'isnil': case 'nileq': case 'bind': case 'needs': case 'seq': case 'view': case 'cast': case 'mix': case 'pick': case 'is': case 'mop': case 'bop': partsOf(e).forEach(expr); break;
            case 'call': case 'strop': case 'lop': case 'cop': case 'oop': for (const a of e.args) expr(a); break;
            case 'index': expr(e.index); break;
            case 'object': for (const [, v] of e.fields) expr(v); break;
            default: break;
        }
    };
    for (const s of stmts) {
        switch (s.s) {
            case 'let': expr(s.value); break;
            case 'random': break;
            case 'return': if (s.value) expr(s.value); break;
            case 'assign': expr(s.value); break;
            case 'store': expr(s.index); expr(s.value); break;
            case 'do': expr(s.value); break;
            case 'emit': for (const a of s.args) expr(a); break;
            case 'if': expr(s.cond); walkExprs(s.then, visit); walkExprs(s.otherwise, visit); break;
            case 'rowLoop': walkExprs(s.body, visit); break;
            case 'while': expr(s.cond); walkExprs(s.body, visit); break;
            case 'throw': expr(s.value); break;
            case 'try': case 'block': for (const b of bodiesOf(s)) walkExprs(b, visit); break;
            case 'leave': break;
        }
    }
}

/** Rewrites one system, minting fresh local ids as it goes. */
class Inliner {
    private readonly extra: Local[] = [];
    private next: number;
    /** Statements to place before the one being rewritten. */
    private hoisted: Stmt[] = [];
    /** The functions whose bodies are being substituted now, innermost last. */
    private readonly inlining = new Set<string>();

    constructor(private readonly fns: ReadonlyMap<string, EirFn>, firstId: number) {
        this.next = firstId;
    }

    get locals(): readonly Local[] { return this.extra; }

    private mint(name: string, type: Local['type']): Local {
        const l: Local = { id: this.next++, name: `${name}$${this.next}`, type };
        this.extra.push(l);
        return l;
    }

    stmts(list: readonly Stmt[]): Stmt[] {
        const out: Stmt[] = [];
        for (const s of list) {
            const saved = this.hoisted;
            this.hoisted = [];
            const rewritten = this.stmt(s);
            out.push(...this.hoisted, rewritten);
            this.hoisted = saved;
        }
        return out;
    }

    private stmt(s: Stmt): Stmt {
        switch (s.s) {
            case 'let': return { ...s, value: this.expr(s.value) };
            case 'random': return s;
            case 'return': return s.value ? { ...s, value: this.expr(s.value) } : s;
            case 'continue': case 'break': return s;
            case 'assign': return { ...s, value: this.expr(s.value) };
            case 'store': return { ...s, index: this.expr(s.index), value: this.expr(s.value) };
            case 'do': return { ...s, value: this.expr(s.value) };
            case 'emit': return { ...s, args: s.args.map((a) => this.expr(a)) };
            case 'if': return {
                s: 'if',
                cond: this.expr(s.cond),
                // Each arm gets its own hoist scope: a temp for a call inside the
                // `then` must not be evaluated when the `else` is taken.
                then: this.stmts(s.then),
                otherwise: this.stmts(s.otherwise),
            };
            case 'throw': return { ...s, value: this.expr(s.value) };
            case 'try': return { ...s, body: this.stmts(s.body), handler: this.stmts(s.handler) };
            case 'leave': return s;
            case 'rowLoop': case 'block': return { ...s, body: this.stmts(s.body) };
            case 'while': {
                // A call in the condition runs once per test, so its temps are
                // taken inside the loop, before a test that breaks out of it.
                let calls = false;
                walkExprs([{ s: 'return', value: s.cond }], (e) => { if (e.e === 'call' && e.target.k === 'fn') calls = true; });
                if (!calls) return { ...s, cond: this.expr(s.cond), body: this.stmts(s.body) };
                const exit: Stmt = { s: 'if', cond: { e: 'not', v: s.cond, type: BOOL }, then: [{ s: 'break' }], otherwise: [] };
                return { s: 'while', cond: { e: 'const', value: true, type: BOOL }, body: [...this.stmts([exit]), ...this.stmts(s.body)] };
            }
        }
    }

    private expr(e: Expr): Expr {
        switch (e.e) {
            case 'const': case 'str': case 'read': case 'svc': case 'len': case 'nil': case 'state': case 'absent': return e;
            case 'as': case 'isnil': case 'needs': case 'view': case 'cast': case 'mix': case 'pick': case 'is': return { ...e, v: this.expr(e.v) };
            case 'seq': return { ...e, first: this.expr(e.first), body: this.expr(e.body) };
            case 'nileq': return { ...e, l: this.expr(e.l), r: this.expr(e.r) };
            case 'bind': return { ...e, v: this.expr(e.v), body: this.expr(e.body) };
            case 'index': return { ...e, index: this.expr(e.index) };
            case 'object': return { ...e, fields: e.fields.map(([k, v]) => [k, this.expr(v)] as const) };
            case 'text': return e;
            case 'strop': case 'lop': case 'cop': case 'oop': case 'bop': case 'mop': case 'host': return { ...e, args: e.args.map((a) => this.expr(a)) };
            case 'neg': return { ...e, v: this.expr(e.v) };
            case 'not': return { ...e, v: this.expr(e.v) };
            case 'bin': return { ...e, l: this.expr(e.l), r: this.expr(e.r) };
            case 'logic': return { ...e, l: this.expr(e.l), r: this.expr(e.r) };
            case 'select':
                return { ...e, cond: this.expr(e.cond), then: this.expr(e.then), otherwise: this.expr(e.otherwise) };
            case 'call': {
                const args = e.args.map((a) => this.expr(a));
                if (e.target.k === 'math') return { ...e, args };
                const def = this.fns.get(e.target.name);
                if (!def) return { ...e, args };
                // A function compiled whole (statements, not one return) stays a call, its arguments taken once by it;
                // so does one being inlined already, which a call to itself would expand without end.
                const only = def.body[0];
                if (!only || only.s !== 'return' || !only.value || this.inlining.has(def.name)) return { ...e, args };
                const subst = new Map<number, Expr>();
                def.params.forEach((p, i) => {
                    // A module resource is the caller's own local, read through, not a value to copy.
                    if (p.type.k === 'res') { subst.set(p.id, args[i]!); return; }
                    const tmp = this.mint(p.name, p.type);
                    this.hoisted.push({ s: 'let', id: tmp.id, value: args[i]! });
                    subst.set(p.id, { e: 'read', place: { p: 'local', id: tmp.id }, type: p.type });
                });
                // A local the body binds is this copy's own.
                for (const b of bindsIn(only.value)) {
                    const l = def.locals.find((x) => x.id === b.id)!;
                    const own = this.mint(l.name, l.type);
                    subst.set(b.id, { e: 'read', place: { p: 'local', id: own.id }, type: l.type });
                }
                // The body is one `return <expr>`, so inlining is substitution.
                this.inlining.add(def.name);
                try {
                    return this.expr(substitute(only.value, subst));
                } finally {
                    this.inlining.delete(def.name);
                }
            }
        }
    }
}

/** Replace reads of the given locals with the expressions bound to them. */
function substitute(e: Expr, subst: ReadonlyMap<number, Expr>): Expr {
    switch (e.e) {
        case 'const': case 'str': case 'nil': case 'state': case 'absent': return e;
        case 'as': case 'isnil': case 'needs': case 'view': case 'cast': case 'mix': case 'pick': case 'is': return { ...e, v: substitute(e.v, subst) };
        case 'seq': return { ...e, first: substitute(e.first, subst), body: substitute(e.body, subst) };
        case 'nileq': return { ...e, l: substitute(e.l, subst), r: substitute(e.r, subst) };
        case 'bind': {
            const to = subst.get(e.id);
            const id = to?.e === 'read' && to.place.p === 'local' ? to.place.id : e.id;
            return { ...e, id, v: substitute(e.v, subst), body: substitute(e.body, subst) };
        }
        case 'read':
            if (e.place.p === 'local') return subst.get(e.place.id) ?? e;
            return { ...e, place: rebase(e.place, subst) };
        // A service question is asked of a PARAMETER, which inlining never
        // rebinds — a module function cannot take one.
        case 'svc': return e;
        case 'neg': return { ...e, v: substitute(e.v, subst) };
        case 'not': return { ...e, v: substitute(e.v, subst) };
        case 'bin': return { ...e, l: substitute(e.l, subst), r: substitute(e.r, subst) };
        case 'logic': return { ...e, l: substitute(e.l, subst), r: substitute(e.r, subst) };
        case 'select': return {
            ...e,
            cond: substitute(e.cond, subst),
            then: substitute(e.then, subst),
            otherwise: substitute(e.otherwise, subst),
        };
        case 'call': return { ...e, args: e.args.map((a) => substitute(a, subst)) };
        case 'strop': case 'lop': case 'cop': case 'oop': case 'bop': case 'mop': case 'host': return { ...e, args: e.args.map((a) => substitute(a, subst)) };
        case 'text': return e;
        case 'index': return { ...e, arr: substitutePlace(e.arr, subst), index: substitute(e.index, subst) };
        case 'len': return { ...e, arr: substitutePlace(e.arr, subst) };
        case 'object': return { ...e, fields: e.fields.map(([k, v]) => [k, substitute(v, subst)] as const) };
    }
}

/** A field of a resource parameter, as the same field of the resource local the call passed. */
function rebase(p: Place, subst: ReadonlyMap<number, Expr>): Place {
    if (p.p === 'local') return substitutePlace(p, subst);
    if (p.p !== 'field' || p.base.p !== 'local') return p;
    const to = subst.get(p.base.id);
    if (!to) return p;
    if (to.e !== 'read' || to.place.p !== 'local') throw new Error('inline: a resource argument must be a resource local');
    return { ...p, base: to.place };
}

/** An array parameter rebound to the array local the call passed. */
function substitutePlace(p: Place, subst: ReadonlyMap<number, Expr>): Place {
    if (p.p !== 'local') return p;
    const to = subst.get(p.id);
    if (!to) return p;
    if (to.e !== 'read') throw new Error('inline: an array argument must be an array local');
    return to.place;
}

function maxId(sys: EirSystem): number {
    let n = 0;
    for (const l of [...sys.params, ...sys.locals]) n = Math.max(n, l.id + 1);
    return n;
}

/**
 * Inline every call to a module function that is one `return`. A call around a
 * cycle stays a call where it comes back to a function being inlined (Inliner),
 * so recursion, of one function or of several, ends in a call and not in an
 * expansion without end; the rest of the system is inlined as ever.
 */
export function inlineSystem(sys: EirSystem, fns: ReadonlyMap<string, EirFn>): EirSystem {
    const inliner = new Inliner(fns, maxId(sys));
    const body = inliner.stmts(sys.body);
    return { ...sys, body, locals: [...sys.locals, ...inliner.locals] };
}

/** The whole module with every system inlined. Types are unchanged, so the
 *  verifier holds on the result exactly as it did on the input. */
export function inlineModule(module: EirModule): EirModule {
    return { ...module, systems: module.systems.map((s) => inlineSystem(s, module.fns)) };
}
