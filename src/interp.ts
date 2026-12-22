// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    interp.ts
 * @brief   A reference interpreter for EIR-high.
 *
 * @details Written before any code generation, for two reasons. It proves the IR
 *          means something on its own, and it is the third implementation a
 *          differential test needs: when compiled output and node disagree, an
 *          oracle that is neither says which one is wrong.
 *
 *          Deliberately dumb — a tree walk with no caching. Its job is to be
 *          obviously correct, not fast; anything clever here would be a second
 *          place for a bug to hide from the backend it exists to check.
 */
import { engine, withAnyEngine } from './engine';
import { HOST_ERROR, hostDone, hostThrown } from './host';
import { askedMath, ERROR_CLASS, CTOR_OF, mixKind, withNil, START, STR_RECEIVER_OPS, type ArrayElem, type MixKind, type BufOp, type EirType, type CollOp, type ListOp, type StrOp, type EirFn, type EirSystem, type Expr, type Place, type QueryArg, type Stmt } from './eir';

/** The module's pure functions, threaded rather than held in a module global. */
export type Fns = ReadonlyMap<string, EirFn>;

/** One component instance, nested exactly as a system reads it. */
export type Row = Record<string, unknown>;

/**
 * How a system reaches the world. Two implementations: the JS-object host below,
 * and the ABI host (abi.ts) that reads flat memory through a SysCtx. One
 * interpreter over both is what proves the ABI is sufficient — a second
 * evaluator would only prove the two evaluators agree.
 */
export interface EirHost {
    /** Rows the query matches, each binding one opaque base per component. */
    /** The rows that have every component of `args` and none of `without`. */
    rows(args: readonly QueryArg[], without?: readonly string[]): Iterable<{ entity: number; binds: readonly unknown[] }>;
    readField(base: unknown, comp: string, path: readonly string[]): number | boolean;
    writeField(base: unknown, comp: string, path: readonly string[], v: number | boolean): void;
    /** An opaque base for a resource, addressed by field like a component. */
    resource(name: string): unknown;
    /**
     * `resource.method(key)`. The two hosts answer it differently and that is
     * the point: one calls the live object, the other reads the bit a host
     * mirrored the answer into. Agreeing is what the differential proves.
     */
    service(resource: string, method: string, key: string | number): boolean;
    /** A string literal as this host holds strings: the text itself in a JS
     *  object, the engine's id for it in flat memory. */
    str(value: string): unknown;
    /** `channel` is the parameter appended to: the command queue, or one
     *  event's writer. Two queues, and a record means nothing without it. */
    emit(channel: string, record: string, args: readonly (number | boolean)[]): void;
    /** Called once after the body, where the SDK's runner flushes. */
    flush(): void;
}

export interface EirWorld {
    /** Entity ids in the order a query walks them. Mutable: a flush removes from it. */
    entities: number[];
    /** component name -> entity -> its row. An absent entity simply has none. */
    readonly comps: ReadonlyMap<string, Map<number, Row>>;
    readonly resources: ReadonlyMap<string, Row>;
    /** event name -> this frame's payloads, which is what a reader walks. */
    readonly events?: ReadonlyMap<string, readonly Row[]>;
    /** event name -> what systems SENT, in field order. Written by a flush. */
    sent?: Map<string, unknown[]>;
}

/** One appended record, waiting for the flush at system end. */
interface Command {
    readonly channel: string;
    readonly record: string;
    readonly args: readonly unknown[];
}

class Frame {
    private readonly slots = new Map<number, unknown>();
    set(id: number, v: unknown): void { this.slots.set(id, v); }
    get(id: number): unknown {
        if (!this.slots.has(id)) throw new Error(`EIR: local %${id} read before it was bound`);
        return this.slots.get(id);
    }
}

function walk(root: unknown, path: readonly string[]): { owner: Record<string, unknown>; key: string } {
    let cur = root as Record<string, unknown>;
    for (let i = 0; i < path.length - 1; i++) {
        const next = cur[path[i]!];
        if (next === null || typeof next !== 'object') {
            throw new Error(`EIR: '${path.slice(0, i + 1).join('.')}' is not a value with fields`);
        }
        cur = next as Record<string, unknown>;
    }
    return { owner: cur, key: path[path.length - 1]! };
}

/** The component or resource a local holds, for the host to resolve fields on. */
type Owners = ReadonlyMap<number, string>;

function readPlace(p: Place, frame: Frame, host: EirHost, owners: Owners): unknown {
    if (p.p === 'local') return frame.get(p.id);
    const base = readPlace(p.base, frame, host, owners);
    const id = p.base.p === 'local' ? p.base.id : -1;
    const owner = owners.get(id);
    // No component or resource behind it: a module function's own object.
    if (owner === undefined) {
        const { owner: o, key } = walk(base, p.path);
        return o[key];
    }
    return host.readField(base, owner, p.path);
}

function writePlace(p: Place, frame: Frame, host: EirHost, owners: Owners, value: unknown): void {
    if (p.p === 'local') { frame.set(p.id, value); return; }
    const base = readPlace(p.base, frame, host, owners);
    const id = p.base.p === 'local' ? p.base.id : -1;
    const owner = owners.get(id);
    if (owner === undefined) {
        const { owner: o, key } = walk(base, p.path);
        o[key] = value;
        return;
    }
    host.writeField(base, owner, p.path, value as number | boolean);
}

/**
 * A Set or a Map as the spec keeps one: a list of entries in the order first added, a deleted one left empty where
 * it was, so a walk by place sees what JS's iterator sees. A JS Map finds a key's place (SameValueZero, as JS).
 */
export class EirColl {
    readonly keys: unknown[] = [];
    readonly values: unknown[] = [];
    readonly live: boolean[] = [];
    private readonly at = new Map<unknown, number>();
    size = 0;
    has(k: unknown): boolean { return this.at.has(k); }
    put(k: unknown, v?: unknown): void {
        const norm = Object.is(k, -0) ? 0 : k;
        const i = this.at.get(norm);
        if (i !== undefined) { this.values[i] = v; return; }
        this.at.set(norm, this.keys.length);
        this.keys.push(norm);
        this.values.push(v);
        this.live.push(true);
        this.size++;
    }
    get(k: unknown): unknown { const i = this.at.get(k); return i === undefined ? undefined : this.values[i]; }
    /** Another of its entries, as an object lists its keys: the array indices by size, then the rest as they were added. */
    copy(): EirColl {
        const place = (k: unknown): number => { const n = Number(k); return Number.isInteger(n) && n >= 0 && n < 4294967295 && String(n) === String(k) ? n : Infinity; };
        const out = new EirColl();
        const live = this.keys.map((k, i) => [k, this.values[i]] as const).filter((_, i) => this.live[i]);
        const sorted = [...live.filter(([k]) => place(k) < Infinity).sort(([a], [b]) => place(a) - place(b)), ...live.filter(([k]) => place(k) === Infinity)];
        for (const [k, v] of sorted) out.put(k, v);
        return out;
    }
    delete(k: unknown): boolean {
        const i = this.at.get(k);
        if (i === undefined) return false;
        this.at.delete(k);
        this.live[i] = false;
        this.size--;
        return true;
    }
    clear(): void {
        for (let i = 0; i < this.live.length; i++) this.live[i] = false;
        this.at.clear();
        this.size = 0;
    }
}

/** The shape each object was made as: what one of any type is asked for. */
const SHAPES = new WeakMap<object, string>();
export function shapedAs<T extends object>(t: EirType, o: T): T {
    if (t.k === 'obj') SHAPES.set(o, t.name);
    return o;
}
/** A function is held as its environment. */
const isFn = (v: object): boolean => /^Env_\d+$/.test(SHAPES.get(v) ?? '');

/** `v`, of `from`, as the one of its types it is said to be: of any type, undefined where it is another. */
export function pickOf(v: unknown, from: EirType, to: EirType): unknown {
    if (from.k !== 'mix' || !from.open || ((v === undefined || v === null) && to.nil)) return v;
    if (to.k === 'f64') return typeof v === 'number' ? v : NaN;
    if (to.k === 'bool') return v === true;
    if (to.k === 'string') return typeof v === 'string' ? v : undefined;
    if (to.k === 'set' || to.k === 'map') return v instanceof EirColl ? v : undefined;
    const kind = mixKind(withNil(to, 0));
    if (!kind || !isKind(v, [kind])) return undefined;
    const shape = to.k === 'obj' ? SHAPES.get(v as object) : undefined;
    return to.k !== 'obj' || shape === undefined || shape === to.name || isFn(v as object) ? v : undefined;
}

/** Whether `v` is of one of `kinds`, an object of `shape` where one is named; an array is of whichever of the arrays is asked for, as a type holds one of them. */
export function isKind(v: unknown, kinds: readonly MixKind[], shape?: string): boolean {
    switch (typeof v) {
        case 'number': return kinds.includes('num');
        case 'boolean': return kinds.includes('bool');
        case 'string': return kinds.includes('str');
        case 'object':
            if (v === null) return false;
            if (kinds.includes('ref')) return true;
            if (kinds.includes('fn')) return isFn(v);
            if (shape !== undefined) return SHAPES.get(v) === shape;
            if (kinds.includes('tuple') && (SHAPES.get(v) !== undefined && Object.hasOwn(v, '0'))) return true;
            if (ArrayBuffer.isView(v)) return kinds.includes('buf');
            return Array.isArray(v) && kinds.some((k) => k === 'list' || k === 'olist' || k === 'slist' || k === 'alist') || (!Array.isArray(v) && kinds.includes('obj'));
        default: return false;
    }
}

/** An operation on a value of one of several types, as JS's own does it. */
export function mixOp(op: 'eq' | 'truth' | 'text', a: readonly unknown[]): unknown {
    return op === 'eq' ? a[0] === a[1] : op === 'truth' ? Boolean(a[0]) : String(a[0]);
}

/** A held typed array's operation, as JS's own does it. */
export function bufOp(op: BufOp, a: readonly unknown[], type: EirType): unknown {
    const b = a[0] as Float64Array;
    const n = (i: number): number => a[i] as number;
    const rest = a.slice(1) as [number, number];
    const make = (from: unknown): unknown => new (globalThis as unknown as Record<string, new (x: unknown) => unknown>)[CTOR_OF[(type as { elem: ArrayElem }).elem]]!(from);
    switch (op) {
        case 'make': case 'copy': return make(a[0]);
        case 'get': { const v = b[n(1)]; return v === undefined && !type.nil ? NaN : v; }
        case 'set': b[n(1)] = n(2); return undefined;
        case 'length': return b.length;
        case 'setAll': b.set(a[1] as ArrayLike<number>, n(2)); return undefined;
        case 'fill': return b.fill(...(a.slice(1) as [number, number, number]));
        case 'slice': return b.slice(...rest);
        case 'subarray': return b.subarray(...rest);
        case 'same': return a[0] === a[1];
    }
}

/** A Set's or a Map's operation on the interpreter's own (EirColl); exported for the SSA's interpreter in the tests. */
export function collOp(op: CollOp, a: readonly unknown[], number: boolean, of?: EirType): unknown {
    const c = a[0] as EirColl;
    // A table is a plain object, and a walk is over the entries a copy of one lists.
    if (op === 'make' && of?.k === 'map' && of.table) return {};
    if (a.length > 0 && !(c instanceof EirColl)) {
        const o = a[0] as Record<string, unknown>;
        const k = a[1] as string;
        switch (op) {
            case 'has': return Object.hasOwn(o, k);
            case 'get': return Object.hasOwn(o, k) ? o[k] : number ? NaN : undefined;
            case 'set': o[k] = a[2]; return undefined;
            case 'delete': return Object.hasOwn(o, k) && delete o[k];
            case 'copy': { const out = new EirColl(); for (const [x, v] of Object.entries(o)) out.put(of?.k === 'map' && of.key.k === 'f64' ? Number(x) : x, v); return out; }
            default: throw new Error(`coll.${op} on a table`);
        }
    }
    switch (op) {
        case 'make': return new EirColl();
        case 'has': return c.has(a[1]);
        case 'add': c.put(a[1]); return undefined;
        case 'set': c.put(a[1], a[2]); return undefined;
        // A number's undefined is NaN here.
        case 'get': { const v = c.get(a[1]); return v === undefined && number ? NaN : v; }
        case 'delete': return c.delete(a[1]);
        case 'clear': c.clear(); return undefined;
        case 'size': return c.size;
        case 'slots': return c.keys.length;
        case 'liveAt': return c.live[a[1] as number] === true;
        case 'keyAt': return c.keys[a[1] as number];
        case 'valueAt': return c.values[a[1] as number];
        case 'copy': return c.copy();
    }
}

/** A pure function cannot see the world, so calling one needs only its own frame. */
function evalExpr(e: Expr, frame: Frame, fns: Fns, host: EirHost, owners: Owners): number | boolean {
    switch (e.e) {
        case 'const': return e.value;
        case 'str': return host.str(e.value) as number | boolean;
        case 'read': return readPlace(e.place, frame, host, owners) as number | boolean;
        case 'index': {
            const arr = readPlace(e.arr, frame, host, owners) as ArrayLike<number>;
            const v = arr[evalExpr(e.index, frame, fns, host, owners) as number];
            return v === undefined && !e.type.nil ? NaN : v as number;
        }
        case 'len': return (readPlace(e.arr, frame, host, owners) as ArrayLike<number>).length;
        case 'text': return e.value as unknown as number;
        case 'strop': {
            if (!STR_RECEIVER_OPS.has(e.op)) return textOp(e.op, e.args.map((a) => evalExpr(a, frame, fns, host, owners) as unknown)) as number;
            // A method of undefined throws when it is read: after the receiver, before the other arguments.
            const receiver = evalExpr(e.args[0]!, frame, fns, host, owners) as unknown;
            if ((receiver === undefined || receiver === null) && STR_RECEIVER_OPS.has(e.op)) throw new TypeError(`Cannot read properties of ${String(receiver)} (reading '${e.op}')`);
            const rest = e.args.slice(1).map((a) => evalExpr(a, frame, fns, host, owners) as unknown);
            return textOp(e.op, [receiver, ...rest]) as number;
        }
        case 'lop': return listOp(e.op, e.args.map((a) => evalExpr(a, frame, fns, host, owners) as unknown), e.type.k === 'f64' && !e.type.nil) as number;
        case 'cop': return collOp(e.op, e.args.map((a) => evalExpr(a, frame, fns, host, owners) as unknown), e.type.k === 'f64' && !e.type.nil, e.type) as number;
        case 'bop': return bufOp(e.op, e.args.map((a) => evalExpr(a, frame, fns, host, owners) as unknown), e.type) as number;
        case 'mix': return evalExpr(e.v, frame, fns, host, owners);
        case 'pick': return pickOf(evalExpr(e.v, frame, fns, host, owners), e.v.type, e.type) as number;
        case 'is': return isKind(evalExpr(e.v, frame, fns, host, owners), e.kinds, e.shape);
        case 'mop': return mixOp(e.op, e.args.map((a) => evalExpr(a, frame, fns, host, owners) as unknown)) as boolean;
        case 'absent': return undefined as unknown as number;
        case 'cast': case 'view': return evalExpr(e.v, frame, fns, host, owners);
        case 'host': {
            const a = e.args.map((x) => evalExpr(x, frame, fns, host, owners) as unknown);
            try { return hostDone(e, a, e.type) as number; } catch (x) { throw new Thrown(hostThrown(x)); }
        }
        case 'nil': return (e.which === 1 ? undefined : null) as unknown as number;
        case 'seq': evalExpr(e.first, frame, fns, host, owners); return evalExpr(e.body, frame, fns, host, owners);
        case 'state': return stateOf(fns) as unknown as number;
        case 'needs': {
            const v = evalExpr(e.v, frame, fns, host, owners) as unknown;
            if (v === undefined || v === null) throw new TypeError(e.write ? `Cannot set properties of ${String(v)} (setting '${e.name}')` : `Cannot read properties of ${String(v)} (reading '${e.name}')`);
            return v as number;
        }
        case 'as': {
            const v = evalExpr(e.v, frame, fns, host, owners) as unknown;
            // Read as plain: ToNumber of what is not there; a boolean not there is false wherever it is read.
            if (!e.type.nil && (v === undefined || v === null)) {
                if (e.type.k === 'f64') return v === undefined ? NaN : 0;
                if (e.type.k === 'bool') return false;
            }
            return v as number;
        }
        case 'isnil': {
            const v = evalExpr(e.v, frame, fns, host, owners) as unknown;
            return (v === undefined && (e.which & 1) !== 0) || (v === null && (e.which & 2) !== 0);
        }
        case 'nileq': return evalExpr(e.l, frame, fns, host, owners) === evalExpr(e.r, frame, fns, host, owners);
        case 'bind':
            frame.set(e.id, evalExpr(e.v, frame, fns, host, owners));
            return evalExpr(e.body, frame, fns, host, owners);
        case 'oop': {
            const a = e.args.map((x) => evalExpr(x, frame, fns, host, owners) as unknown);
            // JS's own: a field of undefined throws its TypeError, after a value written is evaluated.
            if (e.op === 'get') return (a[0] as Record<string, number>)[e.field]!;
            if (e.op === 'set') { (a[0] as Record<string, unknown>)[e.field] = a[1]; return undefined as unknown as number; }
            return a[0] === a[1];
        }
        // A new object; a function returning one returns it, which a caller
        // given a copy cannot tell apart, as nothing else holds it.
        case 'object':
            return shapedAs(e.type, Object.fromEntries(e.fields.map(([k, v]) => [k, evalExpr(v, frame, fns, host, owners)]))) as unknown as number;
        case 'neg': return -(evalExpr(e.v, frame, fns, host, owners) as number);
        case 'not': return !(evalExpr(e.v, frame, fns, host, owners) as boolean);
        case 'select':
            return evalExpr(e.cond, frame, fns, host, owners) ? evalExpr(e.then, frame, fns, host, owners) : evalExpr(e.otherwise, frame, fns, host, owners);
        case 'svc': {
            const owner = owners.get((e.base as { id: number }).id);
            if (!owner) throw new Error(`EIR: '${e.method}' called on an unbound receiver`);
            return host.service(owner, e.method, e.key);
        }
        case 'call': {
            const a = e.args.map((x) => evalExpr(x, frame, fns, host, owners));
            if (e.target.k === 'math') {
                // The engine's own for the ones ECMAScript leaves open, and the
                // host's Math for the rest — which is the same split the C side
                // makes, and the reason the two agree.
                const ex = engine().exact;
                const own = e.target.fn === 'sin' ? ex.sin : e.target.fn === 'cos' ? ex.cos : undefined;
                if (own) return own(a[0] as number);
                const fn = (Math as unknown as Record<string, (...xs: number[]) => number>)[askedMath(e.target.fn) ?? e.target.fn]!;
                return fn(...(a as number[]));
            }
            const def = fns.get(e.target.name);
            if (!def) throw new Error(`EIR: no function '${e.target.name}'`);
            const inner = new Frame();
            def.params.forEach((p, i) => inner.set(p.id, a[i]));
            const out = returned(exec(def.body, inner, fns, host, owners));
            // A module function's body is one `return <expr>`; the control-flow
            // exits belong to a system and cannot reach here.
            if (def.ret.k === 'void') return undefined as unknown as number;
            // An object held by reference may be undefined: an element that was not there.
            if (def.ret.nil || def.ret.k === 'obj' || def.ret.k === 'string') return out as unknown as number;
            if (typeof out !== 'number' && typeof out !== 'boolean' && typeof out !== 'string' && (typeof out !== 'object' || out === null)) {
                throw new Error(`EIR: '${def.name}' returned nothing`);
            }
            return out;
        }
        case 'logic': {
            // Short-circuit, which is why this is not a `bin`: `a && b(…)` must
            // not evaluate b when a is false.
            const l = evalExpr(e.l, frame, fns, host, owners) as boolean;
            if (e.op === '&&') return l ? (evalExpr(e.r, frame, fns, host, owners) as boolean) : false;
            return l ? true : (evalExpr(e.r, frame, fns, host, owners) as boolean);
        }
        case 'bin': {
            const l = evalExpr(e.l, frame, fns, host, owners) as number;
            const r = evalExpr(e.r, frame, fns, host, owners) as number;
            switch (e.op) {
                case '+': return l + r;
                case '-': return l - r;
                case '*': return l * r;
                case '/': return l / r;
                case '%': return l % r;
                case '<': return l < r;
                case '<=': return l <= r;
                case '>': return l > r;
                case '>=': return l >= r;
                case '==': return l === r;
                case '!=': return l !== r;
                case '|': return l | r;
                case '&': return l & r;
                case '^': return l ^ r;
                case '<<': return l << r;
                case '>>': return l >> r;
                case '>>>': return l >>> r;
            }
        }
    }
}

/** Entities carrying every component the query names, in world order. */
/** Rows the query matches, from the host. */
/**
 * How a block ended. A value is a module function returning one; the three
 * symbols are control flow, and only a row loop consumes two of them — anything
 * else passes them up, which is what makes `continue` inside an `if` work.
 */
const LEFT = Symbol('return');
const NEXT_ROW = Symbol('continue');
const NO_MORE_ROWS = Symbol('break');
/** A return of undefined (an object an array did not have): undefined itself is a block that ran to its end. */
const RETURNED_UNDEFINED = Symbol('undefined');

type Exit = number | boolean | undefined | typeof LEFT | typeof NEXT_ROW | typeof NO_MORE_ROWS | typeof RETURNED_UNDEFINED;

/** What a function's body gave, as its caller sees it. */
function returned(out: Exit): Exit {
    return out === RETURNED_UNDEFINED ? undefined : out;
}

/** A `leave` on its way to the end of its block. */
class Left {
    constructor(readonly block: number) {}
}

/** A value the program threw, apart from what the interpreter itself throws. */
export class Thrown {
    constructor(readonly value: unknown) {}
}

/** What a `catch` is given for `e`: a value thrown, or an Error of the module's for one JS throws; a fault of the interpreter's goes on. */
export function caughtOf(e: unknown): unknown {
    if (e instanceof Thrown) return e.value;
    if (e instanceof TypeError || e instanceof RangeError) return { [ERROR_CLASS]: e.name, name: e.name, message: e.message };
    throw e;
}

/** `v`, thrown out of the module, as JS is given it: an Error of its class, or the value. */
export function errorOf(v: unknown): unknown {
    if (typeof v !== 'object' || v === null) return v;
    if ((v as Record<string, unknown>)[HOST_ERROR] !== undefined) return (v as Record<string, unknown>)[HOST_ERROR];
    const { name, message, [ERROR_CLASS]: cls } = v as Record<string, string>;
    const made = new ((globalThis as unknown as Record<string, ErrorConstructor>)[cls!]!)(message);
    if (made.name !== name) made.name = name!;
    return made;
}

function exec(
    stmts: readonly Stmt[], frame: Frame, fns: Fns, host: EirHost, owners: Owners,
): Exit {
    for (const s of stmts) {
        switch (s.s) {
            case 'return':
                if (s.value === null) return LEFT;
                {
                    // null is an answer; only undefined would read as no return at all.
                    const v = evalExpr(s.value, frame, fns, host, owners);
                    return v === undefined ? RETURNED_UNDEFINED : v;
                }
            case 'continue': return NEXT_ROW;
            case 'break': return NO_MORE_ROWS;
            case 'throw': throw new Thrown(evalExpr(s.value, frame, fns, host, owners));
            case 'try': {
                let out: Exit;
                try {
                    out = exec(s.body, frame, fns, host, owners);
                } catch (e) {
                    const v = caughtOf(e);
                    if (s.caught !== null) frame.set(s.caught, v);
                    out = exec(s.handler, frame, fns, host, owners);
                }
                if (out !== undefined) return out;
                break;
            }
            case 'block': {
                const out = exec(s.body, frame, fns, host, owners);
                if ((out as unknown) instanceof Left && (out as unknown as Left).block === s.id) break;
                if (out !== undefined) return out;
                break;
            }
            case 'leave': return new Left(s.block) as unknown as Exit;
            case 'let':
                frame.set(s.id, evalExpr(s.value, frame, fns, host, owners));
                break;
            case 'random': {
                const random = engine().random;
                if (!random) throw new Error('EIR: Math.random, and the engine gives no random state');
                const next = random.next(readPlace(s.state, frame, host, owners) as number);
                writePlace(s.state, frame, host, owners, next);
                frame.set(s.id, random.value(next));
                break;
            }
            case 'assign':
                writePlace(s.target, frame, host, owners, evalExpr(s.value, frame, fns, host, owners));
                break;
            case 'do':
                evalExpr(s.value, frame, fns, host, owners);
                break;
            case 'store': {
                // The typed array itself converts and ignores, as the language says.
                const arr = readPlace(s.arr, frame, host, owners) as Record<number, number>;
                const i = evalExpr(s.index, frame, fns, host, owners) as number;
                arr[i] = evalExpr(s.value, frame, fns, host, owners) as number;
                break;
            }
            case 'emit': {
                const channel = owners.get((s.channel as { id: number }).id);
                if (!channel) throw new Error('EIR: emit to an unbound channel');
                host.emit(channel, s.record, s.args.map((a) => evalExpr(a, frame, fns, host, owners)));
                break;
            }
            case 'if': {
                const out = evalExpr(s.cond, frame, fns, host, owners)
                    ? exec(s.then, frame, fns, host, owners)
                    : exec(s.otherwise, frame, fns, host, owners);
                if (out !== undefined) return out;
                break;
            }
            case 'while': {
                let left: Exit = undefined;
                while (evalExpr(s.cond, frame, fns, host, owners)) {
                    const out = exec(s.body, frame, fns, host, owners);
                    if (out === NEXT_ROW || out === undefined) continue;
                    if (out === NO_MORE_ROWS) break;
                    left = out;
                    break;
                }
                if (left !== undefined) return left;
                break;
            }
            case 'rowLoop': {
                const q = readPlace(s.query, frame, host, owners) as { args: readonly QueryArg[]; without?: readonly string[] };
                for (const row of host.rows(q.args, q.without)) {
                    if (s.entity !== null) frame.set(s.entity, row.entity);
                    s.binds.forEach((id, i) => frame.set(id, row.binds[i]));
                    const out = exec(s.body, frame, fns, host, owners);
                    if (out === NEXT_ROW || out === undefined) continue;
                    if (out === NO_MORE_ROWS) break;
                    return out;
                }
                break;
            }
        }
    }
    return undefined;
}

/** Which component or resource each local names, so the host can resolve fields. */
function ownersOf(sys: EirSystem): Map<number, string> {
    const out = new Map<number, string>();
    for (const l of [...sys.params, ...sys.locals]) {
        // Channels and readers are named too: an emit says WHICH queue, and a
        // reader's rows come from the event it names.
        if (l.type.k === 'comp' || l.type.k === 'res' || l.type.k === 'channel'
            || l.type.k === 'events') out.set(l.id, l.type.name);
    }
    return out;
}

/**
 * Run `sys` against `host`. Parameters are bound from their declared types, the
 * two things the SDK's runner also resolves, and the host flushes at the end
 * because that is where flushSystem_ does.
 */
export function runSystemOn(sys: EirSystem, host: EirHost, fns: Fns = new Map()): void {
    const frame = new Frame();
    const owners = ownersOf(sys);
    for (const p of sys.params) {
        if (p.type.k === 'query') frame.set(p.id, { args: p.type.args, without: p.type.without });
        else if (p.type.k === 'res') frame.set(p.id, host.resource(p.type.name));
        else if (p.type.k === 'channel' || p.type.k === 'service') frame.set(p.id, null);
        // A reader is walked exactly like a one-component query, and the host
        // decides whether those rows come from entities or from a queue.
        else if (p.type.k === 'events') {
            frame.set(p.id, { args: [{ comp: p.type.name, mut: false }] });
        }
        else throw new Error(`EIR: '${p.name}' has no parameter binding for ${p.type.k}`);
    }
    // A system that throws (a helper reading a field of undefined) has its commands and events flushed first, as
    // the SDK's runner flushes a closure's Commands before the throw goes on: what compiled code appended before
    // its throw is handed over the same way.
    try {
        exec(sys.body, frame, fns, host, owners);
    } finally {
        host.flush();
    }
}

/**
 * The JS-object host: components are nested records, as a test builds them.
 * Kept because it is what makes the differential readable; the ABI host in
 * abi.ts is the one that proves the contract.
 */
export function jsHost(world: EirWorld): EirHost {
    const queued: Command[] = [];
    return {
        *rows(args, without) {
            // An event reader is one "component" that is an EVENT: its rows are
            // this frame's payloads, and no entity carries them.
            const only = args.length === 1 ? args[0]!.comp : null;
            const payloads = only === null ? undefined : world.events?.get(only);
            if (payloads) {
                for (const p of payloads) yield { entity: 0, binds: [p] };
                return;
            }
            for (const e of world.entities) {
                if (!args.every((a) => world.comps.get(a.comp)?.has(e))) continue;
                if (without?.some((c) => world.comps.get(c)?.has(e))) continue;
                yield { entity: e, binds: args.map((a) => world.comps.get(a.comp)!.get(e)!) };
            }
        },
        readField(base, _comp, path) {
            const { owner, key } = walk(base, path);
            return owner[key] as number | boolean;
        },
        writeField(base, _comp, path, v) {
            const { owner, key } = walk(base, path);
            owner[key] = v;
        },
        resource(name) {
            const row = world.resources.get(name);
            if (!row) throw new Error(`EIR: no resource '${name}' in the world`);
            return row;
        },
        str(value) {
            return value;
        },
        service(name, method, key) {
            // Over live objects there is nothing to mirror: ask the service.
            const row = world.resources.get(name) as Record<string, unknown> | undefined;
            const fn = row?.[method];
            if (typeof fn !== 'function') throw new Error(`EIR: resource '${name}' has no method '${method}'`);
            return (fn as (k: unknown) => unknown).call(row, key) === true;
        },
        emit(channel, record, args) {
            queued.push({ channel, record, args });
        },
        flush() {
            for (const c of queued) {
                if (c.record === 'send') {
                    // Delivered where a reader would find them NEXT frame, which
                    // is what the SDK's double-buffered bus does.
                    const out = world.sent ?? new Map<string, unknown[]>();
                    if (!world.sent) (world as { sent?: Map<string, unknown[]> }).sent = out;
                    const list = out.get(c.channel) ?? [];
                    list.push(c.args);
                    out.set(c.channel, list);
                    continue;
                }
                if (c.record !== 'despawn') throw new Error(`EIR: no flush for '${c.record}'`);
                const e = c.args[0] as number;
                const at = world.entities.indexOf(e);
                if (at >= 0) world.entities.splice(at, 1);
                for (const rows of world.comps.values()) rows.delete(e);
            }
            queued.length = 0;
        },
    };
}

/** Run against a JS-object world. Shorthand for runSystemOn(sys, jsHost(world)). */
export function runSystem(sys: EirSystem, world: EirWorld, fns: Fns = new Map()): void {
    runSystemOn(sys, jsHost(world), fns);
}

/** Each module's variables, made the first time one is asked for; a module is its functions. */
const STATES = new WeakMap<Fns, Record<string, unknown>>();

function stateOf(fns: Fns): Record<string, unknown> {
    let state = STATES.get(fns);
    if (!state) {
        state = {};
        STATES.set(fns, state);
        for (const [name, f] of fns) if (name.startsWith(START)) exec(f.body, new Frame(), fns, NO_WORLD, new Map());
    }
    return state;
}

/** A host for code that touches no world: every question is a compiler bug. */
const NO_WORLD: EirHost = {
    rows: () => { throw new Error('EIR: a module function has no world to query'); },
    readField: () => { throw new Error('EIR: a module function has no world to read'); },
    writeField: () => { throw new Error('EIR: a module function has no world to write'); },
    resource: () => { throw new Error('EIR: a module function has no resources'); },
    service: () => { throw new Error('EIR: a module function has no services'); },
    str: () => { throw new Error('EIR: a module function holds no strings'); },
    emit: () => { throw new Error('EIR: a module function sends nothing'); },
    flush: () => undefined,
};

/**
 * Call one of a module's functions by name: the reference answer every backend
 * is compared against, as `runSystem` is for a system.
 */
export function callFn(fns: Fns, name: string, args: readonly FnArg[]): number | boolean | string | number[] | FnObject[] | FnObject | undefined {
    const def = fns.get(name);
    if (!def) throw new Error(`EIR: no function '${name}'`);
    return withAnyEngine(() => {
        const frame = new Frame();
        def.params.forEach((p, i) => frame.set(p.id, args[i]));
        let out: ReturnType<typeof returned>;
        try {
            out = returned(exec(def.body, frame, fns, NO_WORLD, new Map()));
        } catch (e) {
            throw e instanceof Thrown ? errorOf(e.value) : e;
        }
        if (def.ret.k === 'void') return undefined;
        if (def.ret.nil || def.ret.k === 'obj' || def.ret.k === 'string') return out as unknown as FnObject;
        if (typeof out !== 'number' && typeof out !== 'boolean' && typeof out !== 'string' && (typeof out !== 'object' || out === null)) {
            throw new Error(`EIR: '${name}' returned nothing`);
        }
        return out as number | boolean | string | number[] | FnObject[] | FnObject;
    });
}

/** An object of a fixed shape, as a module function takes and makes one. */
export interface FnObject { [field: string]: number | boolean | string | FnObject | (number | string | FnObject | undefined)[] | undefined }

/** What a module function takes: a number, a boolean, an object or a typed array it may write. */
export type FnArg = number | boolean | string | number[] | FnObject[] | FnObject | Float64Array | Float32Array | Int32Array | Uint32Array | Int16Array
    | Uint16Array | Int8Array | Uint8Array | Uint8ClampedArray;

/**
 * An array operation as JS does it, on a JS array: JS's own `a[k]`, `push`,
 * `slice` and the rest are the reference, holes and keys that are not indices
 * included. What JS answers undefined (a hole, a missing key, `pop` of an
 * empty array) this layer answers NaN.
 */
export function listOp(op: ListOp, a: readonly unknown[], numbers = true): unknown {
    const v = listOpRaw(op, a);
    // An array of objects answers undefined as itself: a field of it throws.
    return numbers && v === undefined && (op === 'get' || op === 'pop') ? NaN : v;
}

/** listOp, with JS's undefined left as it is: what a test of the range analysis needs to see. */
export function listOpRaw(op: ListOp, a: readonly unknown[]): unknown {
    const xs = a[0] as number[];
    const n = (i: number): number => a[i] as number;
    const has = (i: number): boolean => a.length > i;
    switch (op) {
        case 'make': return [...(a as number[])];
        case 'get': return (xs as unknown as Record<string, number | undefined>)[n(1)];
        case 'length': return xs.length;
        case 'set': (xs as unknown as Record<string, number>)[n(1)] = n(2); return undefined;
        case 'setLength': xs.length = n(1); return undefined;
        case 'push': return xs.push(...(a.slice(1) as number[]));
        case 'pop': return xs.pop();
        case 'slice': return has(2) ? xs.slice(n(1), n(2)) : has(1) ? xs.slice(n(1)) : xs.slice();
        case 'indexOf': return has(2) ? xs.indexOf(n(1), n(2)) : xs.indexOf(n(1));
        case 'includes': return has(2) ? xs.includes(n(1), n(2)) : xs.includes(n(1));
        case 'fill': return has(3) ? xs.fill(n(1), n(2), n(3)) : has(2) ? xs.fill(n(1), n(2)) : xs.fill(n(1));
        case 'holds': return n(1) in xs;
        case 'at': return xs[n(1)];
        case 'same': return xs === a[1];
    }
}

/** A string operation as JS does it: the interpreter is the reference. */
export function textOp(op: StrOp, a: readonly unknown[]): unknown {
    const s = a[0] as string;
    const n = (i: number): number => a[i] as number;
    const has = (i: number): boolean => a.length > i;
    switch (op) {
        case 'concat': case 'plus': return s + (a[1] as string);
        case 'fromNumber': return String(a[0] as number);
        case 'fromBool': return String(a[0] as boolean);
        case 'toNumber': return Number(a[0]);
        case 'parseFloat': return parseFloat(s);
        case 'parseInt': return has(1) ? parseInt(s, n(1)) : parseInt(s);
        case 'toFixed': return (a[0] as number).toFixed(n(1));
        case 'toRadix': return (a[0] as number).toString(n(1));
        case 'show': return String(a[0]);
        case 'fromCharCode': return String.fromCharCode(...(a as number[]));
        case 'length': return s.length;
        case 'charCodeAt': return s.charCodeAt(n(1));
        case 'charAt': return s.charAt(n(1));
        case 'at': return s[n(1)];
        case 'toUpperCase': return s.toUpperCase();
        case 'toLowerCase': return s.toLowerCase();
        case 'slice': return has(2) ? s.slice(n(1), n(2)) : s.slice(n(1));
        case 'substring': return has(2) ? s.substring(n(1), n(2)) : s.substring(n(1));
        case 'indexOf': return has(2) ? s.indexOf(a[1] as string, n(2)) : s.indexOf(a[1] as string);
        case 'lastIndexOf': return has(2) ? s.lastIndexOf(a[1] as string, n(2)) : s.lastIndexOf(a[1] as string);
        case 'includes': return has(2) ? s.includes(a[1] as string, n(2)) : s.includes(a[1] as string);
        case 'startsWith': return has(2) ? s.startsWith(a[1] as string, n(2)) : s.startsWith(a[1] as string);
        case 'endsWith': return has(2) ? s.endsWith(a[1] as string, n(2)) : s.endsWith(a[1] as string);
        case 'eq': return s === a[1];
        case 'ne': return s !== a[1];
        case 'lt': return s < (a[1] as string);
        case 'le': return s <= (a[1] as string);
        case 'gt': return s > (a[1] as string);
        case 'ge': return s >= (a[1] as string);
    }
}
