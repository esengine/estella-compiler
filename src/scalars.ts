// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    scalars.ts
 * @brief   A local object nothing else ever holds becomes its fields: a local each, and no object made.
 *
 * @details Where a local is given nothing but new objects, and is named only to read or write a field of what it
 *          holds, nothing can tell whether the object exists. So
 *          `p = add(p, scale(v, k))`, the two written in place (inlineFns.ts), is arithmetic on six numbers.
 *
 *          Run before the C is written, as inlineFns.ts is: the interpreters run the functions as they were lowered.
 */
import { bindsIn, bodiesOf, eachExpr, exprsOf, partsOf, sameType, type EirFn, type EirType, type Expr, type Local, type Place, type Stmt, type StructDef } from './eir';
import { mapParts } from './inlineFns';

const bare = (e: Expr): Expr => (e.e === 'as' && !e.type.nil ? bare(e.v) : e);
const localOf = (e: Expr): number | null => { const x = bare(e); return x.e === 'read' && x.place.p === 'local' ? x.place.id : null; };
const made = (e: Expr): (Expr & { e: 'object' }) | null => { const x = bare(e); return x.e === 'object' ? x : null; };

/** The write of a local `s` is, or null. */
const writeOf = (s: Stmt): { readonly id: number; readonly value: Expr } | null =>
    (s.s === 'let' ? s : s.s === 'assign' && s.target.p === 'local' ? { id: s.target.id, value: s.value } : null);

/** The locals of `f` that can be their fields, with the fields each has. */
function splittable(f: EirFn, structs: ReadonlyMap<string, StructDef>): Map<number, StructDef> {
    const out = new Map<number, StructDef>();
    for (const l of f.locals) {
        const d = l.type.k === 'obj' && !l.type.nil ? structs.get(l.type.name) : undefined;
        if (d && d.boxed && !d.fn && !d.own && !d.error && !d.host && !d.family) out.set(l.id, d);
    }
    if (out.size === 0) return out;
    const written = new Set<number>();
    const field = (id: number, name: string): EirType | undefined => out.get(id)?.fields.find(([n]) => n === name)?.[1];
    const visit = (e: Expr): void => {
        if (e.e === 'read') { if (e.place.p === 'local') out.delete(e.place.id); return; }
        if (e.e === 'oop' && e.op === 'get') {
            const id = localOf(e.args[0]!);
            const t = id === null ? undefined : field(id, e.field);
            if (t && !e.lacks && sameType(t, e.type)) return;
        }
        for (const b of bindsIn(e)) out.delete(b.id);
        partsOf(e).forEach(visit);
    };
    const list = (stmts: readonly Stmt[]): void => stmts.forEach((s) => {
        const w = writeOf(s);
        const o = w && out.has(w.id) ? made(w.value) : null;
        if (w && out.has(w.id)) {
            const d = out.get(w.id)!;
            if (o && o.fields.length === d.fields.length && o.fields.every(([n, v]) => { const t = d.fields.find(([m]) => m === n)?.[1]; return t !== undefined && sameType(t, v.type); })) written.add(w.id);
            else out.delete(w.id);
        }
        if (o) o.fields.forEach(([, v]) => visit(v));
        else if (s.s === 'do' && s.value.e === 'oop' && s.value.op === 'set') {
            const [to, v] = [s.value.args[0]!, s.value.args[1]!];
            const id = localOf(to);
            const t = id === null ? undefined : field(id, s.value.field);
            if (!t || !sameType(t, v.type)) visit(to);
            visit(v);
        } else exprsOf(s).forEach(visit);
        if (s.s === 'try' && s.caught !== null) out.delete(s.caught);
        bodiesOf(s).forEach(list);
    });
    list(f.body);
    for (const id of [...out.keys()]) if (!written.has(id)) out.delete(id);
    return out;
}

function split(f: EirFn, structs: ReadonlyMap<string, StructDef>): EirFn | null {
    const found = splittable(f, structs);
    if (found.size === 0) return null;
    const names = new Map(f.locals.map((l) => [l.id, l.name]));
    let next = Math.max(-1, ...[...f.params, ...f.locals].map((l) => l.id)) + 1;
    const locals: Local[] = f.locals.filter((l) => !found.has(l.id));
    const local = (name: string, type: EirType): number => { locals.push({ id: next, name, type }); return next++; };
    const parts = new Map([...found].map(([id, d]) => [id, new Map(d.fields.map(([n, t]) => [n, { id: local(`${names.get(id)!}_${n.replace(/\W/g, '')}`, t), type: t }]))]));
    const read = (x: { readonly id: number; readonly type: EirType }): Expr => ({ e: 'read', place: { p: 'local', id: x.id }, type: x.type });
    const expr = (e: Expr): Expr => {
        if (e.e === 'oop' && e.op === 'get') {
            const id = localOf(e.args[0]!);
            const at = id === null ? undefined : parts.get(id)?.get(e.field);
            if (at) return read(at);
        }
        return mapParts(e, expr);
    };
    const catches = JSON.stringify(f.body).includes('"s":"try"');
    const reads = (e: Expr, ids: ReadonlySet<number>): boolean => (e.e === 'read' && e.place.p === 'local' && ids.has(e.place.id)) || partsOf(e).some((x) => reads(x, ids));
    const list = (stmts: readonly Stmt[]): Stmt[] => stmts.flatMap((s): Stmt[] => {
        const w = writeOf(s);
        const own = w && parts.get(w.id);
        if (w && own) {
            const values = made(w.value)!.fields.map(([n, v]) => ({ to: own.get(n)!, value: expr(v) }));
            const ids = new Set([...own.values()].map((x) => x.id));
            const give = (to: { readonly id: number }, value: Expr): Stmt => ({ s: 'assign', target: { p: 'local', id: to.id }, value });
            // `p = { x: p.y, y: p.x }`: every value is of what p was.
            // And where the function catches, none is written if working out another throws.
            if (!catches && !values.some((v, k) => k > 0 && reads(v.value, ids))) return values.map((v) => give(v.to, v.value));
            const held = values.map((v) => ({ ...v, id: local('was', v.to.type) }));
            return [...held.map((h): Stmt => ({ s: 'let', id: h.id, value: h.value })), ...held.map((h) => give(h.to, read({ id: h.id, type: h.to.type })))];
        }
        if (s.s === 'do' && s.value.e === 'oop' && s.value.op === 'set') {
            const id = localOf(s.value.args[0]!);
            const at = id === null ? undefined : parts.get(id)?.get(s.value.field);
            if (at) return [{ s: 'assign', target: { p: 'local', id: at.id }, value: expr(s.value.args[1]!) }];
        }
        switch (s.s) {
            case 'let': case 'assign': case 'do': case 'throw': return [{ ...s, value: expr(s.value) }];
            case 'return': return [s.value ? { ...s, value: expr(s.value) } : s];
            case 'store': return [{ ...s, index: expr(s.index), value: expr(s.value) }];
            case 'if': return [{ ...s, cond: expr(s.cond), then: list(s.then), otherwise: list(s.otherwise) }];
            case 'while': return [{ ...s, cond: expr(s.cond), body: list(s.body) }];
            case 'try': return [{ ...s, body: list(s.body), handler: list(s.handler) }];
            case 'block': return [{ ...s, body: list(s.body) }];
            default: return [s];
        }
    });
    const body = list(f.body);
    return { ...f, body, locals };
}

/** `fns` with each such local as its fields; one held in a field of another is one in its turn. */
export function splitObjects(fns: ReadonlyMap<string, EirFn>, structs: ReadonlyMap<string, StructDef>): Map<string, EirFn> {
    return new Map([...fns].map(([name, was]) => {
        let f = was;
        for (let round = 0; round < 4 && !f.host; round++) { const now = split(f, structs); if (!now) break; f = now; }
        return [name, f === fns.get(name) && !f.locals.some((l) => l.name === 'made') ? f : tidy(f)];
    }));
}

/** `f` without the locals nothing in it names any more. */
function tidy(f: EirFn): EirFn {
    const named = new Set<number>();
    const place = (p: Place): void => { if (p.p === 'local') named.add(p.id); else place(p.base); };
    const visit = (e: Expr): void => eachExpr(e, (x) => {
        if (x.e === 'read') place(x.place);
        if (x.e === 'index' || x.e === 'len') place(x.arr);
        if (x.e === 'bind') named.add(x.id);
    });
    const list = (stmts: readonly Stmt[]): void => stmts.forEach((s) => {
        const w = writeOf(s);
        if (w) named.add(w.id);
        if (s.s === 'store') place(s.arr);
        if (s.s === 'random') named.add(s.id);
        if (s.s === 'try' && s.caught !== null) named.add(s.caught);
        exprsOf(s).forEach(visit);
        bodiesOf(s).forEach(list);
    });
    list(f.body);
    return { ...f, locals: f.locals.filter((l) => named.has(l.id)) };
}
