// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    ownership.ts
 * @brief   Which locals of strings, arrays and objects hold what they hold without a count of their own.
 *
 * @details A local of a string, an array or an object owns what it holds: a count taken when it is written, the
 *          old value let go of, and what it holds at the end let go of. One that only ever takes what something
 *          else already holds (an element of an array, a field of an object, a parameter, another such local, a
 *          literal) can instead borrow it, with no count at all, as long as nothing could let go of it while the
 *          local still needs it: no operation that may let go of a string, an array or an object runs where the
 *          local's value is live.
 *
 *          What may let go: a call to a function that writes (effects.ts), an array of strings or objects whose
 *          element is replaced or removed (set, pop, setLength, fill), a field of a string, an array or an object
 *          written, and a write to a local that owns one (it lets go of the old). Pushing lets go of nothing. What
 *          is let go of is of a type, and frees only what is of that type or reachable through its fields and
 *          elements: a point let go of frees no box, so a local borrowing a box is not threatened by it.
 *
 *          A local of a part of such a string (one unit, a slice) borrows as well where the caller holds it as a span:
 *          the units it shows are the string's, and are there for as long as that is.
 *
 *          Liveness is over the SSA (ssa.ts, whose `hold` marks each write to such a local), found to a fixpoint:
 *          a local that cannot borrow owns, and its writes then may let go of what others borrowed.
 */
import { bodiesOf, bindsIn, eachExpr, exprsOf, heldBy, isRef, type EirFn, type EirType, type Expr, type Stmt, type StructDef } from './eir';
import type { SsaFn, SsaInst, ValueId } from './ssa';

/** The parameters of `fn` it writes: each owns what it holds, counted once more as it comes in, for the caller holds it too. */
export function writtenParams(fn: EirFn): Set<number> {
    const written = writes(fn.body);
    return new Set(fn.params.filter((p) => isRef(p.type) && written.has(p.id)).map((p) => p.id));
}

/** What a borrowing local may take: what something else holds while it is read. */
function source(e: Expr, params: ReadonlySet<number>, borrowing: ReadonlySet<number>, part: (e: Expr) => boolean): boolean {
    const local = (x: Expr): boolean => x.e === 'read' && x.place.p === 'local';
    switch (e.e) {
        case 'text': case 'nil': case 'absent': return true;
        case 'as': case 'needs': case 'cast': case 'mix': case 'pick': return source(e.v, params, borrowing, part);
        case 'strop': return part(e) && (local(e.args[0]!) || source(e.args[0]!, params, borrowing, () => false));
        case 'read': return e.place.p === 'local' && (params.has(e.place.id) || borrowing.has(e.place.id));
        case 'lop': return (e.op === 'get' || e.op === 'at') && local(e.args[0]!);
        case 'cop': return (e.op === 'get' || e.op === 'keyAt' || e.op === 'valueAt') && local(e.args[0]!);
        case 'oop': return e.op === 'get' && local(e.args[0]!);
        default: return false;
    }
}

/** Each write to a local in a body, with the value written. */
function writes(body: readonly Stmt[], out = new Map<number, Expr[]>()): Map<number, Expr[]> {
    for (const s of body) {
        for (const e of exprsOf(s)) for (const b of bindsIn(e)) out.set(b.id, [...(out.get(b.id) ?? []), b.v]);
        if (s.s === 'let') out.set(s.id, [...(out.get(s.id) ?? []), s.value]);
        else if (s.s === 'assign' && s.target.p === 'local') out.set(s.target.id, [...(out.get(s.target.id) ?? []), s.value]);
        else for (const b of bodiesOf(s)) writes(b, out);
    }
    return out;
}

/** The array operations that replace or remove an element: each lets go of one of strings or objects. */
const REPLACES: ReadonlySet<string> = new Set(['set', 'pop', 'setLength', 'fill']);

/** A type as a key: what a value let go of may free is named by these. */
function keyOf(t: EirType): string {
    if (t.k === 'list') return `list(${keyOf(t.elem)})`;
    if (t.k === 'obj') return `obj:${t.name}`;
    if (t.k === 'mix') return `mix(${t.of.map(keyOf).join(',')})`;
    if (t.k === 'set') return `set(${keyOf(t.key)})`;
    if (t.k === 'map') return `map(${keyOf(t.key)},${keyOf(t.value)})`;
    return t.k;
}

/** The keys of `t` and of every type reachable through its elements and fields: what letting go of a `t` may free. */
function reach(t: EirType, structs: ReadonlyMap<string, StructDef>, out = new Set<string>()): Set<string> {
    const k = keyOf(t);
    if (out.has(k)) return out;
    out.add(k);
    if (t.k === 'mix' && t.open) out.add(ANY);
    for (const h of heldBy(t, structs)) if (isRef(h)) reach(h, structs, out);
    return out;
}

/**
 * The locals each borrowing local's value may be of, itself or a part of, through others that borrow. A string holds
 * nothing: a write to a local that owns one lets go of what is of that local, and of no other's.
 */
function madeOf(written: ReadonlyMap<number, readonly Expr[]>, borrowing: ReadonlySet<number>): (local: number, owner: number) => boolean {
    const from = new Map<number, Set<number>>();
    const read = (e: Expr, out: Set<number>): void => {
        if (e.e === 'as' || e.e === 'needs') read(e.v, out);
        else if (e.e === 'read' && e.place.p === 'local') out.add(e.place.id);
        else if (e.e === 'strop') read(e.args[0]!, out);
    };
    for (const id of borrowing) { const out = new Set<number>(); written.get(id)!.forEach((e) => read(e, out)); from.set(id, out); }
    return (local, owner) => {
        const seen = new Set<number>();
        const find = (id: number): boolean => {
            if (seen.has(id)) return false;
            seen.add(id);
            return [...from.get(id) ?? []].some((x) => x === owner || find(x));
        };
        return find(local);
    };
}

/** Among the keys of what is let go of: one of any type may have held anything. */
const ANY = 'any';
/** Whether letting go of `frees` may free what a local of type `t` borrows: one of several types is whichever it is. */
function mayFree(frees: ReadonlySet<string> | 'all', t: EirType): boolean {
    if (frees === 'all' || frees.has(ANY)) return true;
    if (t.k !== 'mix') return frees.has(keyOf(t));
    return (t.open === true && frees.size > 0) || frees.has(keyOf(t)) || t.of.some((x) => isRef(x) && frees.has(keyOf(x)));
}

/**
 * What `inst` may free, `owners` being the locals that own theirs: the keys of the types (`all` for a call to a
 * function that writes, which may let go of anything), or null.
 */
function letsGo(f: SsaFn, inst: SsaInst, owners: ReadonlySet<number>, pure: (fn: string) => boolean,
    structs: ReadonlyMap<string, StructDef>): Set<string> | 'all' | null {
    switch (inst.op) {
        case 'call': return pure(inst.fn) ? null : 'all';
        case 'lop': {
            if (!REPLACES.has(inst.fn)) return null;
            const list = f.values[inst.args[0]!]!.type;
            return list.k === 'list' && isRef(list.elem) ? reach(list.elem, structs) : null;
        }
        case 'cop': {
            // What a collection lets go of when one of its entries is replaced, deleted or cleared.
            if (inst.fn !== 'set' && inst.fn !== 'delete' && inst.fn !== 'clear') return null;
            const coll = f.values[inst.args[0]!]!.type;
            const out = new Set<string>();
            for (const t of heldBy(coll, structs)) if (isRef(t)) for (const k of reach(t, structs)) out.add(k);
            return out.size > 0 ? out : null;
        }
        case 'oop': {
            if (inst.fn !== 'set') return null;
            const v = f.values[inst.args[1]!]!.type;
            return isRef(v) ? reach(v, structs) : null;
        }
        case 'hold': return owners.has(inst.local) ? reach(inst.type, structs) : null;
        default: return null;
    }
}

/** The values each block uses at its end: its terminator's, and its successors' phi arguments from it. */
function endUses(f: SsaFn, b: number): ValueId[] {
    const block = f.blocks[b]!;
    const out: ValueId[] = [];
    const t = block.term;
    if (t?.k === 'branch') out.push(t.cond);
    if (t?.k === 'return' && t.value !== null) out.push(t.value);
    const succs = t?.k === 'jump' ? [t.to] : t?.k === 'branch' ? [t.then, t.otherwise] : [];
    for (const s of succs) {
        const sb = f.blocks[s]!;
        const k = sb.preds.indexOf(b);
        for (const phi of sb.phis) { const a = phi.args[k]; if (a !== undefined) out.push(a); }
    }
    return out;
}

/**
 * The locals of `fn` that borrow what they hold. `pure` says whether a function of the module writes nothing (and
 * so lets go of nothing a caller holds), `part` whether a local may hold what `e` cuts out of a string as a span.
 */
export function borrowedLocals(fn: EirFn, f: SsaFn, pure: (fn: string) => boolean,
    structs: ReadonlyMap<string, StructDef> = new Map(), part: (local: number, e: Expr) => boolean = () => false): Set<number> {
    const typeOf = new Map([...fn.params, ...fn.locals].map((l) => [l.id, l.type] as const));
    const own = writtenParams(fn);
    const params = new Set(fn.params.filter((p) => isRef(p.type) && !own.has(p.id)).map((p) => p.id));
    const refs = [...own, ...fn.locals.filter((l) => isRef(l.type)).map((l) => l.id)];
    const written = writes(fn.body);
    // What a view is of is read through the view, which no use of the local shows: it is held to the function's end.
    const viewed = new Set<number>();
    const views = (body: readonly Stmt[]): void => {
        for (const s of body) {
            for (const e of exprsOf(s)) eachExpr(e, (x) => { if (x.e === 'view' && x.v.e === 'read' && x.v.place.p === 'local') viewed.add(x.v.place.id); });
            bodiesOf(s).forEach(views);
        }
    };
    views(fn.body);
    // What a `catch` is given, it is given to keep.
    const caught = (body: readonly Stmt[]): void => { for (const s of body) { if (s.s === 'try' && s.caught !== null) viewed.add(s.caught); bodiesOf(s).forEach(caught); } };
    caught(fn.body);
    let borrowing = new Set(refs.filter((id) => (written.get(id) ?? []).length > 0 && !viewed.has(id) && !own.has(id)));
    const localOf = new Map<ValueId, number>();
    for (const id of refs) for (const v of f.locals.get(id) ?? []) localOf.set(v, id);

    for (;;) {
        // What each local may take.
        const next = new Set([...borrowing].filter((id) => written.get(id)!.every((e) => source(e, params, borrowing, (x) => part(id, x)))));
        // Liveness of the borrowing locals' values, block by block, to a fixpoint.
        const tracked = (v: ValueId): boolean => next.has(localOf.get(v) ?? -1);
        const liveIn = f.blocks.map(() => new Set<ValueId>());
        const liveOut = f.blocks.map(() => new Set<ValueId>());
        for (let changed = true; changed;) {
            changed = false;
            for (let b = f.blocks.length - 1; b >= 0; b--) {
                const block = f.blocks[b]!;
                const out = new Set<ValueId>(endUses(f, b).filter(tracked));
                const t = block.term;
                const succs = t?.k === 'jump' ? [t.to] : t?.k === 'branch' ? [t.then, t.otherwise] : [];
                for (const s of succs) for (const v of liveIn[s]!) out.add(v);
                const live = new Set(out);
                for (let k = block.insts.length - 1; k >= 0; k--) {
                    const inst = block.insts[k]!;
                    live.delete(inst.id);
                    for (const a of inst.args) if (tracked(a)) live.add(a);
                }
                for (const phi of block.phis) live.delete(phi.id);
                if (out.size !== liveOut[b]!.size || live.size !== liveIn[b]!.size) changed = true;
                liveOut[b] = out;
                liveIn[b] = live;
            }
        }
        // A borrowing local whose value is live across something that may let go of what it borrowed owns.
        const owners = new Set(refs.filter((id) => !next.has(id)));
        const failed = new Set<number>();
        const of = madeOf(written, next);
        for (let b = 0; b < f.blocks.length; b++) {
            const block = f.blocks[b]!;
            const live = new Set(liveOut[b]);
            for (let k = block.insts.length - 1; k >= 0; k--) {
                const inst = block.insts[k]!;
                live.delete(inst.id);
                const frees = letsGo(f, inst, owners, pure, structs);
                if (frees && inst.op === 'hold' && inst.type.k === 'string') {
                    for (const v of live) if (of(localOf.get(v)!, inst.local)) failed.add(localOf.get(v)!);
                } else if (frees) for (const v of live) if (mayFree(frees, typeOf.get(localOf.get(v)!)!)) failed.add(localOf.get(v)!);
                for (const a of inst.args) if (tracked(a)) live.add(a);
            }
        }
        const kept = new Set([...next].filter((id) => !failed.has(id)));
        if (kept.size === borrowing.size) return kept;
        borrowing = kept;
    }
}
