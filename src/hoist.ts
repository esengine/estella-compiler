// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    hoist.ts
 * @brief   A typed array read out of the same field on every pass of a loop, read once before it.
 *
 * @details `for (...) g.data[i] += i` looks up `g`, its field, and the array's elements and length each pass. Where
 *          nothing the loop does can point `g` or the field elsewhere, they are taken once, as a view, and the loop
 *          is one over a parameter's elements: its accesses are proved and made as those are (loops.ts, ranges.ts).
 *
 *          An object that is not there throws where it is first read, which may be never: the loop is kept as it was
 *          for that, beside the one that reads the view.
 */
import { bodiesOf,
    BOOL, eachExpr, exprsOf, STATE, type EirFn, type EirType, type Expr, type Local, type Place, type Stmt,
} from './eir';
import { written } from './loops';

/** The fields (`Shape.name`) each function may write, by itself or through what it calls; null where that is not known. */
function fieldsWritten(fns: ReadonlyMap<string, EirFn>): (name: string) => ReadonlySet<string> | null {
    const own = new Map<string, { readonly fields: Set<string>; readonly calls: Set<string> }>();
    for (const [name, f] of fns) {
        const at = { fields: new Set<string>(), calls: new Set<string>() };
        walk(f.body, (e) => note(e, at));
        own.set(name, at);
    }
    for (let grew = true; grew;) {
        grew = false;
        for (const at of own.values()) {
            const before = at.fields.size;
            for (const c of at.calls) for (const f of own.get(c)?.fields ?? []) at.fields.add(f);
            if (at.fields.size > before) grew = true;
        }
    }
    return (name) => own.get(name)?.fields ?? null;
}

function note(e: Expr, at: { readonly fields: Set<string>; readonly calls: Set<string> }): void {
    if (e.e === 'oop' && e.op === 'set') at.fields.add(`${(e.args[0]!.type as { name: string }).name}.${e.field}`);
    if (e.e === 'call' && e.target.k === 'fn') at.calls.add(e.target.name);
}

function walk(list: readonly Stmt[], visit: (e: Expr) => void): void {
    for (const s of list) {
        for (const e of exprsOf(s)) eachExpr(e, visit);
        for (const b of bodiesOf(s)) walk(b, visit);
    }
}

type BufType = EirType & { k: 'buf' };

/** `g.data`, read of a local or of the module's variables: what names it, or null for any other expression. */
function fieldOf(e: Expr): { readonly key: string; readonly field: string; readonly of: Expr } | null {
    if (e.e !== 'oop' || e.op !== 'get' || e.type.k !== 'buf' || e.type.nil) return null;
    const of = e.args[0]!;
    if (of.e === 'state') return { key: `${STATE}.${e.field}`, field: `${STATE}.${e.field}`, of };
    if (of.e !== 'read' || of.place.p !== 'local' || of.type.k !== 'obj' || of.type.nil) return null;
    return { key: `${of.place.id}.${e.field}`, field: `${of.type.name}.${e.field}`, of };
}

/** Every function of `fns` with its loops' arrays read once, where they may be. */
export function hoistViews(fns: ReadonlyMap<string, EirFn>): Map<string, EirFn> {
    const writes = fieldsWritten(fns);
    return new Map([...fns].map(([name, f]) => [name, new Hoister(f, writes).run()]));
}

class Hoister {
    private readonly added: Local[] = [];
    private next: number;

    constructor(private readonly f: EirFn, private readonly writes: (name: string) => ReadonlySet<string> | null) {
        this.next = 1 + Math.max(-1, ...[...f.params, ...f.locals].map((l) => l.id));
    }

    run(): EirFn {
        const body = this.list(this.f.body);
        return this.added.length === 0 ? this.f : { ...this.f, locals: [...this.f.locals, ...this.added], body };
    }

    private list(list: readonly Stmt[]): Stmt[] {
        return list.flatMap((s): Stmt[] => {
            if (s.s === 'if') return [{ ...s, then: this.list(s.then), otherwise: this.list(s.otherwise) }];
            if (s.s === 'try') return [{ ...s, body: this.list(s.body), handler: this.list(s.handler) }];
            if (s.s === 'block') return [{ ...s, body: this.list(s.body) }];
            if (s.s !== 'while') return [s];
            const out = this.loop(s);
            return out ?? [{ ...s, body: this.list(s.body) }];
        });
    }

    private local(name: string, type: EirType): Local {
        const l = { id: this.next++, name, type };
        this.added.push(l);
        return l;
    }

    /** The loop over views of the fields it may read once, and as it was for an object that is not there; null where there are none. */
    private loop(s: Stmt & { s: 'while' }): Stmt[] | null {
        const at = { fields: new Set<string>(), calls: new Set<string>() };
        const found = new Map<string, { readonly field: string; readonly of: Expr; readonly read: Expr }>();
        const look = (e: Expr): void => {
            note(e, at);
            if (e.e !== 'bop' || (e.op !== 'get' && e.op !== 'set' && e.op !== 'length')) return;
            const f = fieldOf(e.args[0]!);
            if (f && !found.has(f.key)) found.set(f.key, { ...f, read: e.args[0]! });
        };
        eachExpr(s.cond, look);
        walk(s.body, look);
        if (found.size === 0) return null;
        for (const c of at.calls) {
            const theirs = this.writes(c);
            if (!theirs) return null;
            for (const f of theirs) at.fields.add(f);
        }
        const changed = written([s]);
        for (const [key, f] of found) {
            if (at.fields.has(f.field) || (f.of.e === 'read' && changed.has((f.of.place as { id: number }).id))) found.delete(key);
        }
        if (found.size === 0) return null;
        const views = new Map<string, Place>();
        const pre: Stmt[] = [];
        for (const [key, f] of found) {
            const type = f.read.type as BufType;
            const held = this.local('%field', type);
            const view = this.local('%view', { k: 'array', elem: type.elem });
            pre.push({ s: 'let', id: held.id, value: f.read },
                { s: 'let', id: view.id, value: { e: 'view', v: { e: 'read', place: { p: 'local', id: held.id }, type }, type: view.type } });
            views.set(key, { p: 'local', id: view.id });
        }
        const objects = new Map([...found.values()].flatMap((f) => (f.of.e === 'read' ? [[(f.of.place as { id: number }).id, f.of] as const] : [])));
        const missing = [...objects.values()].map((of): Expr => ({ e: 'isnil', which: 3, v: of, type: BOOL }));
        const [quick] = new Views(views).stmts([s]);
        const inner = quick as Stmt & { s: 'while' };
        const fast: Stmt[] = [...pre, { ...inner, body: this.list(inner.body) }];
        if (missing.length === 0) return fast;
        const cond = missing.reduce((l, r): Expr => ({ e: 'logic', op: '||', l, r, type: BOOL }));
        // Each statement is one object, in one place: the analyses' facts are keyed by it.
        return [{ s: 'if', cond, then: [structuredClone(s)], otherwise: fast }];
    }
}

/** A loop with each element and length of the arrays in `views` read and written through those. */
class Views {
    constructor(private readonly views: ReadonlyMap<string, Place>) {}

    private view(e: Expr): Place | null {
        const f = fieldOf(e);
        return f ? this.views.get(f.key) ?? null : null;
    }

    stmts(list: readonly Stmt[]): Stmt[] {
        return list.map((s): Stmt => {
            switch (s.s) {
                case 'do': {
                    const { value: v } = s;
                    const arr = v.e === 'bop' && v.op === 'set' ? this.view(v.args[0]!) : null;
                    if (arr) return { s: 'store', arr, index: this.expr((v as { args: readonly Expr[] }).args[1]!), value: this.expr((v as { args: readonly Expr[] }).args[2]!) };
                    return { ...s, value: this.expr(v) };
                }
                case 'let': case 'assign': return { ...s, value: this.expr(s.value) };
                case 'return': return { ...s, value: s.value && this.expr(s.value) };
                case 'store': return { ...s, index: this.expr(s.index), value: this.expr(s.value) };
                case 'if': return { ...s, cond: this.expr(s.cond), then: this.stmts(s.then), otherwise: this.stmts(s.otherwise) };
                case 'while': return { ...s, cond: this.expr(s.cond), body: this.stmts(s.body) };
                case 'throw': return { ...s, value: this.expr(s.value) };
                case 'try': return { ...s, body: this.stmts(s.body), handler: this.stmts(s.handler) };
                case 'block': return { ...s, body: this.stmts(s.body) };
                default: return structuredClone(s);
            }
        });
    }

    private expr(e: Expr): Expr {
        if (e.e === 'bop' && (e.op === 'get' || e.op === 'length')) {
            const arr = this.view(e.args[0]!);
            if (arr) return e.op === 'get' ? { e: 'index', arr, index: this.expr(e.args[1]!), type: e.type } : { e: 'len', arr, type: e.type };
        }
        // Rebuilt whole, each expression in it an object of its own.
        const out = { ...e } as Record<string, unknown>;
        for (const k of ['l', 'r', 'v', 'cond', 'then', 'otherwise', 'index', 'first', 'body'] as const) if (out[k]) out[k] = this.expr(out[k] as Expr);
        if (Array.isArray(out['args'])) out['args'] = (out['args'] as Expr[]).map((a) => this.expr(a));
        if (e.e === 'object') out['fields'] = e.fields.map(([n, v]) => [n, this.expr(v)]);
        return out as unknown as Expr;
    }
}
