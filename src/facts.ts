// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    facts.ts
 * @brief   What the range analysis proves, in the terms the C emitter asks.
 *
 * @details For each module function: which locals can be held as an int64 —
 *          every value they ever hold a whole number within 2^53, never NaN or
 *          -0, so the int64 and the double are the same number — and which
 *          array accesses need no test, their index proved a whole number from
 *          0 to the array's length - 1 wherever they run. An expression lowered
 *          in two places (a step copied before a `continue`) has both values'
 *          ranges joined: a fact holds only if it holds at each.
 *
 *          A loop not inside another is a region the emitter may speculate in: locals it reads that may be
 *          fractions, NaN or past 2^53 by what the analysis can see, but every value of which the loop gives a
 *          whole number when they come in whole, are held as int64 in a fast copy of the loop. Its entry checks
 *          they come in whole, each write it cannot prove whole is guarded, and a failed check goes on in the
 *          loop as written (codegen/emitLoops.ts). The region's facts come from the function analysed again taking those
 *          values to be whole (ranges.ts analyzeRegion): an assumption reaches no other function.
 */
import { bodiesOf, partsOf, type EirFn, type Expr, type Stmt } from './eir';
import { analyzeModule, analyzeRegion, insideArray, INT32_BOUNDS as INT32, join, sameString, WHOLE, type Bounds, type Range, type Ranges } from './ranges';
import { wholeRange } from './reprs';
import { buildSsa, type SsaFn, type ValueId } from './ssa';

export interface FnFacts {
    /** What `e` can be wherever it runs, or null where it never does. */
    range(e: Expr): Range | null;
    /** Locals held as an integer in C: every value they hold is whole within 2^53, never NaN or -0. */
    readonly intLocals: ReadonlySet<number>;
    /** What a local can hold wherever it is written, or null where it never is. */
    localRange(id: number): Range | null;
    /** Index expressions every access by which is inside its array. */
    readonly insideIndex: ReadonlySet<Expr>;
    /** Each loop not inside another in which speculating pays, by its statement. */
    readonly regions: ReadonlyMap<Stmt, Region>;
    /** The function as the analyses saw it. */
    readonly ssa: SsaFn;
}

/** A loop's fast copy: its facts while every speculated local holds a whole number within ±2^52, never NaN or -0. */
export interface Region {
    range(e: Expr): Range | null;
    localRange(id: number): Range | null;
    /** Every int64 local of the fast copy: the proven ones and the speculated ones. */
    readonly intLocals: ReadonlySet<number>;
    /** The locals (and parameters) only the fast copy holds as int64; its entry checks each. */
    readonly speculated: ReadonlySet<number>;
    /** What the loop only reads that its entry checks lies in a box: what is worked out from it is then whole without a guard. */
    readonly narrowed: ReadonlyMap<number, Bounds>;
    /** The locals the loop writes: of those a fast copy holds otherwise, what it hands back when it ends. */
    readonly written: ReadonlySet<number>;
    /** Writes to a speculated local whose value a guard checks before it is stored. */
    readonly guarded: ReadonlySet<Stmt>;
    readonly insideIndex: ReadonlySet<Expr>;
}

/** What an analysis says of a loop. */
type LoopFacts = Pick<FnFacts, 'range' | 'localRange' | 'intLocals' | 'insideIndex'>;

/** Whether evaluating `e` calls a module function, which a guard may not run twice. */
function calls(e: Expr): boolean {
    return JSON.stringify(e).includes('"k":"fn"');
}

/** What each function's facts are under one analysis. */
function factsOf(fn: EirFn, f: SsaFn, r: Ranges): {
    range(e: Expr): Range | null; localRange(id: number): Range | null; intLocals: Set<number>; insideIndex: Set<Expr>;
} {
    const live = (id: number): boolean => r.reachable.has(f.values[id]!.block);
    const range = (e: Expr): Range | null => {
        const ids = (f.exprs.get(e) ?? []).filter(live);
        return ids.length === 0 ? null : ids.map((id) => r.of(id)).reduce(join);
    };
    const localRange = (id: number): Range | null => {
        const ids = (f.locals.get(id) ?? []).filter(live);
        return ids.length === 0 ? null : ids.map((v) => r.of(v)).reduce(join);
    };
    const intLocals = new Set<number>();
    for (const l of fn.locals) {
        if (l.type.k !== 'f64') continue;
        const ids = (f.locals.get(l.id) ?? []).filter(live);
        if (ids.length > 0 && ids.every((id) => wholeRange(r.of(id)))) intLocals.add(l.id);
    }
    // One index may serve a read and a store (`a[i] += x`): all of its accesses together.
    const byIndex = new Map<Expr, number[]>();
    const add = (index: Expr, ids: readonly number[]): void => {
        byIndex.set(index, [...(byIndex.get(index) ?? []), ...ids]);
    };
    for (const [e, ids] of f.exprs) if (e.e === 'index') add(e.index, ids);
    for (const [s, ids] of f.stores) if (s.s === 'store') add(s.index, ids);
    for (const [e, ids] of f.exprs) if (e.e === 'strop' && (e.op === 'charCodeAt' || e.op === 'at')) add(e.args[1]!, ids);
    const insideIndex = new Set<Expr>();
    for (const [index, all] of byIndex) {
        const ids = all.filter(live);
        if (ids.length > 0 && ids.every((id) => {
            const a = f.values[id]!;
            return insideArray(r.of(a.args[1]!), a.op === 'strop' ? sameString(f, a.args[0]!) : a.args[0]!);
        })) insideIndex.add(index);
    }
    return { range, localRange, intLocals, insideIndex };
}

/** What a loop reads and writes, local by local: the region a speculation is made in. */
interface RegionUses {
    readonly reads: Map<number, Expr[]>;
    readonly writes: Map<number, Stmt[]>;
    /** Locals a write in the loop cannot speculate: one from Math.random, or one that calls a module function. */
    readonly unsafe: Set<number>;
    /** Locals read as an index (or a term of one) or as a side of a comparison: worth holding whole unwritten. */
    readonly wanted: Set<number>;
    /** The locals multiplied by something. */
    readonly factors: Set<number>;
    /** The indices, and the sides of comparisons: worth working out as integers. */
    readonly indices: Expr[];
    readonly compared: Expr[];
}

function regionUses(loop: Stmt & { s: 'while' }): RegionUses {
    const u: RegionUses = { reads: new Map(), writes: new Map(), unsafe: new Set(), wanted: new Set(), factors: new Set(), indices: [], compared: [] };
    const add = <K, V>(m: Map<K, V[]>, k: K, v: V): void => { m.set(k, [...(m.get(k) ?? []), v]); };
    const localOf = (e: Expr): number | null => (e.e === 'read' && e.place.p === 'local' ? e.place.id : null);
    const want = (e: Expr): void => {
        const id = localOf(e);
        if (id !== null) u.wanted.add(id);
        else if (e.e === 'bin' && (e.op === '+' || e.op === '-' || e.op === '*')) { want(e.l); want(e.r); }
    };
    const expr = (e: Expr): void => {
        switch (e.e) {
            case 'read': if (e.place.p === 'local') add(u.reads, e.place.id, e); break;
            // Written where no statement is, so no guard can stand on the write.
            case 'bind': u.unsafe.add(e.id); expr(e.v); expr(e.body); break;
            case 'index': want(e.index); u.indices.push(e.index); expr(e.index); break;
            case 'bin':
                if (['<', '<=', '>', '>=', '==', '!='].includes(e.op)) { want(e.l); want(e.r); u.compared.push(e.l, e.r); }
                if (e.op === '*') for (const x of [e.l, e.r]) { const id = localOf(x); if (id !== null) u.factors.add(id); }
                expr(e.l); expr(e.r); break;
            case 'logic': expr(e.l); expr(e.r); break;
            case 'neg': case 'not': expr(e.v); break;
            case 'select': expr(e.cond); expr(e.then); expr(e.otherwise); break;
            case 'as': case 'isnil': case 'nileq': case 'needs': case 'seq': case 'view': case 'cast': case 'mix': case 'pick': case 'is': case 'mop': case 'bop': partsOf(e).forEach(expr); break;
            case 'call': case 'strop': case 'lop': case 'cop': case 'oop': e.args.forEach(expr); break;
            case 'object': e.fields.forEach(([, f]) => expr(f)); break;
            default: break;
        }
    };
    const stmts = (list: readonly Stmt[]): void => {
        for (const st of list) {
            switch (st.s) {
                case 'let': add(u.writes, st.id, st); if (calls(st.value)) u.unsafe.add(st.id); expr(st.value); break;
                case 'assign':
                    if (st.target.p === 'local') { add(u.writes, st.target.id, st); if (calls(st.value)) u.unsafe.add(st.target.id); }
                    expr(st.value); break;
                case 'random': u.unsafe.add(st.id); break;
                case 'store': want(st.index); u.indices.push(st.index); expr(st.index); expr(st.value); break;
                case 'do': expr(st.value); break;
                case 'return': if (st.value) expr(st.value); break;
                case 'emit': st.args.forEach(expr); break;
                case 'if': expr(st.cond); stmts(st.then); stmts(st.otherwise); break;
                case 'while': expr(st.cond); stmts(st.body); break;
                case 'throw': expr(st.value); break;
                case 'try': stmts(st.body); stmts(st.handler); break;
                case 'block': stmts(st.body); break;
                case 'rowLoop': stmts(st.body); break;
                default: break;
            }
        }
    };
    expr(loop.cond);
    stmts(loop.body);
    return u;
}

/**
 * The locals a loop reads as a double: an operand of arithmetic that is not a whole number within 2^53 by `range`
 * (a division, a fraction, a sum too large), or an argument of a call, whose number parameters are doubles.
 */
function doubleReads(loop: Stmt & { s: 'while' }, range: (e: Expr) => Range | null): Set<number> {
    const out = new Set<number>();
    const mark = (e: Expr): void => { if (e.e === 'read' && e.place.p === 'local') out.add(e.place.id); };
    JSON.stringify(loop, (_k, v: unknown) => {
        const e = v as Expr | null;
        if (e && typeof e === 'object' && 'e' in e) {
            if (e.e === 'bin' && ['+', '-', '*', '/', '%'].includes(e.op)) {
                const r = range(e);
                if (e.op === '/' || !r || !wholeRange(r)) { mark(e.l); mark(e.r); }
            } else if (e.e === 'neg') {
                const r = range(e);
                if (!r || !wholeRange(r)) mark(e.v);
            } else if (e.e === 'call') {
                e.args.forEach(mark);
            }
        }
        return v;
    });
    return out;
}

/** The locals a whole number is made of by sums, products and remainders: not what is rounded or divided on the way. */
function termsIn(e: Expr, out: Set<number> = new Set()): Set<number> {
    if (e.e === 'read' && e.place.p === 'local') out.add(e.place.id);
    else if (e.e === 'bin' && ['+', '-', '*', '%'].includes(e.op)) { termsIn(e.l, out); termsIn(e.r, out); }
    else if (e.e === 'neg') termsIn(e.v, out);
    else if (e.e === 'select') { termsIn(e.then, out); termsIn(e.otherwise, out); }
    return out;
}

/** The loops of a body not inside another loop. */
function outerLoops(body: readonly Stmt[], out: (Stmt & { s: 'while' })[] = []): (Stmt & { s: 'while' })[] {
    for (const s of body) {
        if (s.s === 'while') out.push(s);
        else for (const b of bodiesOf(s)) outerLoops(b, out);
    }
    return out;
}

/**
 * What a loop's entry may ask of what it only reads, the widest first: an int32; one two of which multiply within
 * 2^53; three, or two and a small constant; and that with what is multiplied not 0, so that no product is
 * -0; and four.
 */
const BOXES: readonly ((factor: boolean) => Bounds)[] = [
    () => INT32,
    () => ({ lo: -(2 ** 26), hi: 2 ** 26 }),
    () => ({ lo: -(2 ** 24), hi: 2 ** 24 }),
    (factor) => (factor ? { lo: 1, hi: 2 ** 24 } : { lo: -(2 ** 24), hi: 2 ** 24 }),
    (factor) => ({ lo: factor ? 1 : -(2 ** 17), hi: 2 ** 17 }),
];
/** From this one on, a box a long array's loop may be outside of: asked only where it leaves nothing at all to check. */
const SMALL = 4;

/**
 * A loop's region, if any local is worth speculating in it. Candidates: the number locals and parameters not
 * already whole that the loop writes (not from Math.random or a call), and ones it only reads as an index or a side
 * of a comparison (a loop's bound). Taking every value a candidate holds where the loop reads it to be whole (what
 * the entry check and the guards make so), a written one stays if no value the loop writes to it can then be a
 * fraction or -0, which no guard could make whole; until the set holds still. The region's facts take the writes
 * to be whole too, and each write that assumption narrows is guarded.
 */
function regionOf(fn: EirFn, f: SsaFn, loop: Stmt & { s: 'while' }, module: ReadonlyMap<string, Ranges>, plain: FnFacts): Region | null {
    const u = regionUses(loop);
    const numbers = new Map([...fn.params, ...fn.locals].map((l) => [l.id, l.type.k === 'f64' && !l.type.nil] as const));
    const readIds = (id: number): ValueId[] => (u.reads.get(id) ?? []).flatMap((e) => f.exprs.get(e) ?? []);
    const writeIds = (id: number): ValueId[] => (u.writes.get(id) ?? []).flatMap((st) => f.writes.get(st) ?? []);
    // What an index or a side of a comparison is made of, through what the loop writes, by sums and products alone.
    const chain = new Set(u.wanted);
    for (let grew = true; grew;) {
        grew = false;
        for (const id of [...chain]) for (const st of u.writes.get(id) ?? []) for (const from of termsIn((st as { value: Expr }).value)) if (!chain.has(from)) { chain.add(from); grew = true; }
    }
    const fixed = [...chain].filter((id) => numbers.get(id) && !u.writes.has(id) && !u.unsafe.has(id) && (u.reads.get(id) ?? []).length > 0);
    /** The boxes `fixed` is taken to lie in where the function does not say it does already. */
    const boxed = (box: ((factor: boolean) => Bounds) | null): Map<number, Bounds> => new Map(box === null ? [] : fixed.map((id) => [id, box(u.factors.has(id))] as const)
        .filter(([id, b]) => { const x = plain.localRange(id); return !x || !wholeRange(x) || x.lo < b.lo || x.hi > b.hi; }));
    // Each round: of the candidates, keep those no value the loop writes to can be a fraction or -0 (taking what
    // comes in whole, which the entry check and the guards make so); then keep of those only what is worth holding
    // whole: what indexes or is compared, and what a value written to such a local is made from, through kept
    // locals alone. Until the set holds still.
    const candidatesIn = (boxes: ReadonlyMap<number, Bounds>): Set<number> | null => {
        let candidates = new Set<number>();
        for (const id of new Set([...u.reads.keys(), ...u.writes.keys()])) {
            if (numbers.get(id) && !plain.intLocals.has(id) && !u.unsafe.has(id)) candidates.add(id);
        }
        // What a read gives that no write in the loop made: a value coming in, or a meeting of writes (a phi). A value
        // written in the loop is never taken to be whole here: a local the loop defines reads its own write, and
        // assuming that would prove the write.
        const comingIn = (): [ValueId, Bounds][] => {
            const written = new Set([...candidates].flatMap(writeIds));
            return [...candidates].flatMap((id) => readIds(id).filter((v) => !written.has(v)).map((v): [ValueId, Bounds] => [v, boxes.get(id) ?? WHOLE]));
        };
        for (let round = 0; candidates.size > 0; round++) {
            if (round === 16) return null;
            const inBoxes = [...boxes].flatMap(([id, b]) => readIds(id).map((v): [ValueId, Bounds] => [v, b]));
            const r = analyzeRegion(f, module, new Map([...inBoxes, ...comingIn()]));
            const whole = new Set([...candidates].filter((id) => writeIds(id).filter((v) => r.reachable.has(f.values[v]!.block))
                .every((v) => !r.of(v).frac && !r.of(v).negz)));
            const worth = new Set([...u.wanted].filter((id) => whole.has(id)));
            for (let grew = true; grew;) {
                grew = false;
                for (const id of [...worth]) {
                    for (const st of u.writes.get(id) ?? []) {
                        for (const from of termsIn((st as { value: Expr }).value)) {
                            if (whole.has(from) && !worth.has(from)) { worth.add(from); grew = true; }
                        }
                    }
                }
            }
            const same = worth.size === candidates.size;
            candidates = worth;
            if (same) break;
        }
        return candidates;
    };
    // The entry asks what it may of what the loop only reads, the widest box first: under one, a local may fit an int32
    // (which vectorises, as an int64 does not) and an index be whole: with both sides of a picture under 2^26,
    // `y * w + x` stays within 2^53.
    interface Plan { readonly candidates: ReadonlySet<number>; readonly boxes: Map<number, Bounds>; readonly r: Ranges; readonly sf: LoopFacts }
    const planned = (box: ((factor: boolean) => Bounds) | null): Plan | null => {
        const boxes = boxed(box);
        const candidates = candidatesIn(boxes);
        if (!candidates) return null;
        // Only what is held as an integer has a box to be in.
        for (const id of [...boxes.keys()]) if (!candidates.has(id) && !plain.intLocals.has(id)) boxes.delete(id);
        if (candidates.size === 0 && boxes.size === 0) return { candidates, boxes, r: module.get(f.name)!, sf: plain };
        const assume = new Map<ValueId, Bounds>([...candidates].flatMap((id) => [...readIds(id), ...writeIds(id)]).map((v) => [v, WHOLE]));
        for (const [id, b] of boxes) for (const v of readIds(id)) assume.set(v, b);
        const r = analyzeRegion(f, module, assume);
        return { candidates, boxes, r, sf: factsOf(fn, f, r) };
    };
    const inside32 = (x: Range | null): boolean => !!x && x.lo >= INT32.lo && x.hi <= INT32.hi;
    const given = [...u.writes].filter(([id]) => numbers.get(id) && chain.has(id));
    /** How much of what is worth it is whole with nothing left to check. */
    const good = ({ candidates, r, sf }: Plan): number => {
        const is = (e: Expr): boolean => { const x = sf.range(e); return x !== null && wholeRange(x); };
        const free = given.filter(([id, sts]) => (candidates.has(id) || plain.intLocals.has(id)) && sts.every((st) => !(f.writes.get(st) ?? []).some((v) => r.assumed.has(v))));
        return 3 * u.indices.filter(is).length + 3 * free.length + u.compared.filter(is).length;
    };
    const most = 3 * u.indices.length + 3 * given.length + u.compared.length;
    const first = planned(null);
    if (!first) return null;
    let best = first;
    let score = good(first);
    for (const [k, box] of fixed.length > 0 ? BOXES.entries() : []) {
        if (score === most && k > 0) break;
        const at = planned(box);
        if (!at) continue;
        const asDouble = k === 0 ? doubleReads(loop, at.sf.range) : new Set<number>();
        const pays = [...u.writes.keys()].some((id) => asDouble.has(id) && inside32(at.sf.localRange(id)) && !inside32(first.sf.localRange(id)));
        const now = good(at);
        if (k >= SMALL ? now === most : now > score || pays) { best = at; score = now; }
    }
    const { candidates, boxes: narrowed, r, sf } = best;
    if (candidates.size === 0 && narrowed.size === 0) return null;
    const guarded = new Set<Stmt>();
    for (const id of candidates) {
        for (const st of u.writes.get(id) ?? []) {
            if ((f.writes.get(st) ?? []).some((v) => r.assumed.has(v))) guarded.add(st);
        }
    }
    const written = new Set(u.writes.keys());
    return {
        range: sf.range, localRange: sf.localRange, insideIndex: sf.insideIndex,
        intLocals: new Set([...plain.intLocals, ...candidates]), speculated: candidates, narrowed, written, guarded,
    };
}

/** The facts of every function in a module, with the regions each may speculate in. `exports`: those called from outside it, or any. */
export function moduleFacts(fns: ReadonlyMap<string, EirFn>, exports: ReadonlySet<string> | null = null): Map<string, FnFacts> {
    const ssa = new Map<string, SsaFn>([...fns].map(([n, f]) => [n, buildSsa(f)]));
    const proven = analyzeModule(ssa, new Map(), exports);
    const out = new Map<string, FnFacts>();
    for (const [name, fn] of fns) {
        const f = ssa.get(name)!;
        const base = factsOf(fn, f, proven.get(name)!);
        const plain: FnFacts = { ...base, regions: new Map(), ssa: f };
        const regions = new Map<Stmt, Region>();
        for (const loop of outerLoops(fn.body)) {
            const region = regionOf(fn, f, loop, proven, plain);
            if (region) regions.set(loop, region);
        }
        out.set(name, { ...base, regions, ssa: f });
    }
    return out;
}
