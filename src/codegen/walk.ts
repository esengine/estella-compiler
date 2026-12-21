// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    codegen/walk.ts
 * @brief   Questions about statements the emitters ask before writing them: what is read, called, emitted.
 */

import type { SysPlan } from '../abi';
import { partsOf, type EirFn, type EirModule, type EirSystem, type Expr, type Place, type Stmt } from '../eir';

/** Every local `stmts` reads, into `out`: what the output declares, so it has no variable the compiler warns about. */
export function readsOf(stmts: readonly Stmt[], out: Set<number>): void {
    const place = (p: Place): void => {
        if (p.p === 'local') { out.add(p.id); return; }
        place(p.base);
    };
    const expr = (e: Expr): void => {
        switch (e.e) {
            case 'const': case 'str': break;
            case 'read': place(e.place); break;
            case 'neg': case 'not': expr(e.v); break;
            case 'bin': case 'logic': expr(e.l); expr(e.r); break;
            case 'select': expr(e.cond); expr(e.then); expr(e.otherwise); break;
            // The receiver IS read: the bit is at an offset from its base.
            case 'svc': place(e.base); break;
            case 'as': case 'isnil': case 'nileq': case 'bind': partsOf(e).forEach(expr); break;
            case 'call': case 'strop': case 'lop': case 'cop': case 'oop': for (const a of e.args) expr(a); break;
            case 'index': place(e.arr); expr(e.index); break;
            case 'len': place(e.arr); break;
            case 'object': for (const [, v] of e.fields) expr(v); break;
        }
    };
    for (const s of stmts) {
        switch (s.s) {
            case 'let': expr(s.value); break;
            case 'store': place(s.arr); expr(s.index); expr(s.value); break;
            case 'do': expr(s.value); break;
            case 'random': place(s.state); break;
            case 'return': if (s.value) expr(s.value); break;
            case 'continue': case 'break': break;
            // A field target READS its base to compute the address; a local
            // target does not, which is exactly the distinction that decides
            // whether a bound row local is dead.
            case 'assign':
                if (s.target.p === 'field') place(s.target.base);
                expr(s.value);
                break;
            case 'emit': place(s.channel); for (const a of s.args) expr(a); break;
            case 'if': expr(s.cond); readsOf(s.then, out); readsOf(s.otherwise, out); break;
            case 'rowLoop': place(s.query); readsOf(s.body, out); break;
            case 'while': expr(s.cond); readsOf(s.body, out); break;
        }
    }
}

/** Locals a rowLoop binds; they are declared per iteration, not per function. */
export function loopBound(stmts: readonly Stmt[], out: Set<number>): void {
    for (const s of stmts) {
        if (s.s === 'rowLoop') {
            if (s.entity !== null) out.add(s.entity);
            for (const b of s.binds) out.add(b);
            loopBound(s.body, out);
        } else if (s.s === 'if') {
            loopBound(s.then, out);
            loopBound(s.otherwise, out);
        } else if (s.s === 'while') {
            loopBound(s.body, out);
        }
    }
}

export function hasEmit(stmts: readonly Stmt[], only?: (s: Extract<Stmt, { s: 'emit' }>) => boolean): boolean {
    return stmts.some((s) => (s.s === 'emit' && (!only || only(s)))
        || ((s.s === 'rowLoop' || s.s === 'while') && hasEmit(s.body, only))
        || (s.s === 'if' && (hasEmit(s.then, only) || hasEmit(s.otherwise, only))));
}

/** The string literals the emitted code holds, sorted and once each. */
export function stringsOf(module: EirModule, systems: readonly EirSystem[]): string[] {
    const out = new Set<string>();
    const expr = (e: Expr): void => {
        switch (e.e) {
            case 'str': out.add(e.value); break;
            case 'bin': case 'logic': expr(e.l); expr(e.r); break;
            case 'neg': case 'not': expr(e.v); break;
            case 'select': expr(e.cond); expr(e.then); expr(e.otherwise); break;
            case 'as': case 'isnil': case 'nileq': case 'bind': partsOf(e).forEach(expr); break;
            case 'call': case 'strop': case 'lop': case 'cop': case 'oop': for (const a of e.args) expr(a); break;
            case 'index': expr(e.index); break;
            case 'object': for (const [, v] of e.fields) expr(v); break;
            default: break;
        }
    };
    const stmts = (list: readonly Stmt[]): void => {
        for (const s of list) {
            switch (s.s) {
                case 'let': expr(s.value); break;
                case 'assign': expr(s.value); break;
                case 'store': expr(s.index); expr(s.value); break;
                case 'do': expr(s.value); break;
                case 'return': if (s.value) expr(s.value); break;
                case 'emit': for (const a of s.args) expr(a); break;
                case 'if': expr(s.cond); stmts(s.then); stmts(s.otherwise); break;
                case 'rowLoop': stmts(s.body); break;
                case 'while': expr(s.cond); stmts(s.body); break;
                default: break;
            }
        }
    };
    for (const name of calledFns(module, systems)) stmts(module.fns.get(name)!.body);
    for (const sys of systems) stmts(sys.body);
    return [...out].sort();
}

/** Module functions still called after the inliner ran, in declaration order. */
export function calledFns(module: EirModule, systems: readonly EirSystem[]): string[] {
    const want = new Set<string>();
    const visitExpr = (e: Expr): void => {
        switch (e.e) {
            case 'call':
                if (e.target.k === 'fn' && !want.has(e.target.name)) {
                    want.add(e.target.name);
                    const def = module.fns.get(e.target.name);
                    if (def) visit(def.body);
                }
                for (const a of e.args) visitExpr(a);
                break;
            case 'bin': case 'logic': visitExpr(e.l); visitExpr(e.r); break;
            case 'neg': case 'not': visitExpr(e.v); break;
            case 'select': visitExpr(e.cond); visitExpr(e.then); visitExpr(e.otherwise); break;
            case 'index': visitExpr(e.index); break;
            case 'object': for (const [, v] of e.fields) visitExpr(v); break;
            default: break;
        }
    };
    const visit = (stmts: readonly Stmt[]): void => {
        for (const s of stmts) {
            switch (s.s) {
                case 'let': case 'assign': visitExpr(s.value); break;
                case 'store': visitExpr(s.index); visitExpr(s.value); break;
                case 'do': visitExpr(s.value); break;
                case 'return': if (s.value) visitExpr(s.value); break;
                case 'emit': for (const a of s.args) visitExpr(a); break;
                case 'if': visitExpr(s.cond); visit(s.then); visit(s.otherwise); break;
                case 'rowLoop': visit(s.body); break;
                case 'while': visitExpr(s.cond); visit(s.body); break;
            }
        }
    };
    for (const sys of systems) visit(sys.body);
    // Declaration order, so a helper that calls a helper is defined first.
    return [...module.fns.keys()].filter((n) => want.has(n));
}

/**
 * Whether this system appends a COMMAND record — an emit that is not an event.
 *
 * The BODY, not the declaration: taking `Commands()` and never despawning
 * writes nothing, and refusing on the channel would send a system back to the
 * interpreter for a promise it does not make.
 */
export function writesCommands(sys: EirSystem, plan: SysPlan): boolean {
    const writerSlots = new Set(plan.writers.map((w) => w.slot));
    const isCommand = (channel: Place): boolean => {
        if (channel.p !== 'local') return true;
        const at = plan.slots.get(channel.id);
        return at === undefined || at.table !== 'channel' || !writerSlots.has(at.slot);
    };
    const walk = (body: readonly Stmt[]): boolean => body.some((s) => {
        if (s.s === 'emit') return isCommand(s.channel);
        if (s.s === 'rowLoop' || s.s === 'while') return walk(s.body);
        if (s.s === 'if') return walk(s.then) || walk(s.otherwise);
        return false;
    });
    return walk(sys.body);
}

/** Whether any statement in `list`, at any depth, is one of `set`. */
export function holdsAny(list: readonly Stmt[], set: { has(s: Stmt): boolean }): boolean {
    return list.some((st) => set.has(st)
        || (st.s === 'if' && (holdsAny(st.then, set) || holdsAny(st.otherwise, set)))
        || ((st.s === 'while' || st.s === 'rowLoop') && holdsAny(st.body, set)));
}

/** The object locals a body makes a new object for, each needing storage of its own. */
export function storedObjects(stmts: readonly Stmt[], out: number[] = []): number[] {
    for (const s of stmts) {
        if (s.s === 'let' && s.value.type.k === 'struct' && (s.value.e === 'object' || s.value.e === 'call')) out.push(s.id);
        else if (s.s === 'if') { storedObjects(s.then, out); storedObjects(s.otherwise, out); }
        else if (s.s === 'while' || s.s === 'rowLoop') storedObjects(s.body, out);
    }
    return out;
}

/** The functions `roots` call, transitively, the roots included, in a stable order. */
export function reachableFns(fns: ReadonlyMap<string, EirFn>, roots: readonly string[]): EirFn[] {
    const seen = new Set<string>();
    const visit = (name: string): void => {
        if (seen.has(name)) return;
        const f = fns.get(name);
        if (!f) throw new Error(`codegen: no function '${name}'`);
        seen.add(name);
        JSON.stringify(f.body, (_k, v: unknown) => {
            const call = v as { e?: string; target?: { k: string; name?: string } } | null;
            if (call && call.e === 'call' && call.target?.k === 'fn') visit(call.target.name!);
            return v;
        });
    };
    roots.forEach(visit);
    return [...fns.values()].filter((f) => seen.has(f.name));
}

/** Whether `stmts` call one of `names` (a call of a module function, at any depth). */
export function callsAny(stmts: readonly Stmt[], names: ReadonlySet<string>): boolean {
    let found = false;
    JSON.stringify(stmts, (_k, v: unknown) => {
        const call = v as { e?: string; target?: { k: string; name?: string } } | null;
        if (call && call.e === 'call' && call.target?.k === 'fn' && names.has(call.target.name!)) found = true;
        return found ? undefined : v;
    });
    return found;
}
