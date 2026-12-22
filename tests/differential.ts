// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    differential.ts — run a module's functions three ways (as
 *          JavaScript, through the interpreter, as C built by the host
 *          compiler) on the same inputs, and report every answer that differs.
 *          Test scaffolding: module.test.ts and fuzz.test.ts share it.
 */
import { cField } from '../src/codegen/ctypes';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    CFLAGS, compilerFlags, callFn, emitModuleC, findHostCC, openmpFlags,
    KIND, collKind, keptIn, slotOf, nativeElem, typeName, withNil, type ArrayElem, type EirFn, type EirType, type FnArg, type FnObject, type ModuleLowering,
} from '../src/index';
import { EirColl } from '../src/interp';
import { crossing } from '../src/codegen/refParts';
import { cType, collC } from '../src/codegen/ctypes';

const nameOf = (kind: string): string => `es_${kind.length === 1 ? 'set' : 'map'}_${kind}`;

/** What the interpreter holds a Set or a Map as, for the ones JS does, at any depth: each once. */
function forEir<T>(v: T, seen = new Map<unknown, unknown>()): T {
    if (typeof v !== 'object' || v === null || ArrayBuffer.isView(v)) return v;
    const known = seen.get(v);
    if (known) return known as T;
    if (v instanceof Set || v instanceof Map) {
        const c = new EirColl();
        seen.set(v, c);
        v.forEach((x: unknown, k: unknown) => { c.put(forEir(k, seen), v instanceof Map ? forEir(x, seen) : undefined); });
        return c as T;
    }
    seen.set(v, v);
    for (const [k, x] of Object.entries(v)) (v as Record<string, unknown>)[k] = forEir(x, seen);
    return v;
}

/** The element types by their number in the runtime (runtime/buf.h). */
const KINDS: readonly ArrayElem[] = ['f64', 'f32', 'i32', 'u32', 'i16', 'u16', 'i8', 'u8', 'u8c'];

type StructDef = NonNullable<ReturnType<ModuleLowering['structs']['get']>>;

export type Answer = number | boolean | string | number[] | FnObject[] | FnObject | undefined;
export type Native = Record<string, (...xs: FnArg[]) => Answer>;

/** A call's arguments copied as one: an object two of them hold, or an array holds twice, is still one. */
export function copyArgs(args: readonly FnArg[]): FnArg[] {
    return structuredClone([...args]);
}

/** What a call answers, or 'throw' for JS's TypeError (a field of undefined), or an Error whose `said` is what the program threw. */
export function answerOf(run: () => Answer): Answer | 'throw' | Error {
    try {
        return run();
    } catch (e) {
        if (e instanceof TypeError || e instanceof RangeError) return 'throw';
        // One of the program's own, shown by what it says; a fault of the interpreter's is a bug.
        if (e instanceof Error && (e.message.startsWith('EIR') || e instanceof ReferenceError)) throw e;
        return Object.assign(new Error('thrown'), { said: e instanceof Error ? `${e.name}: ${e.message}` : typeof e === 'string' ? `'${e}` : String(e) });
    }
}

export const isArray = (a: FnArg): a is Exclude<FnArg, number | boolean | FnObject> => ArrayBuffer.isView(a);

export interface DifferentialResult {
    /** Set when the C did not build cleanly: the compiler's output. */
    readonly build: string | null;
    /** `f(args) = js, interpreter gave x`, for every call the interpreter answered differently. */
    readonly interpreted: readonly string[];
    /** `f(args) = js, C gave x`, for every call the C answered differently. */
    readonly compiled: readonly string[];
    /** Set when the C did not finish or failed. */
    readonly run: string | null;
    readonly calls: number;
}

/** What the harness's C needs of the runtime. */
export interface Refs { strings: boolean; lists: boolean; objects: boolean; objectLists: boolean; stringLists: boolean; nilStrings: boolean; state: boolean; bufs: boolean; cycles: boolean; mixes: boolean; anyLists: boolean; errors: boolean }

/** How a module's calls are drawn and shown: inputs from a seed, answers as text. */
export interface Codec {
    tuples(types: readonly EirType[]): Generator<FnArg[]>;
    decode(result: Answer | 'throw' | Error, args: readonly FnArg[], f?: EirFn): string;
    encode(args: readonly FnArg[], f?: EirFn): string;
    seat(v: unknown, t: EirType): void;
}

export function codec(
    lowered: ModuleLowering,
    { calls = 400, seed = 0x2545f491 }: { calls?: number; seed?: number } = {},
): Codec & { harness(fns: readonly EirFn[], refs: Refs): string } {
    type TypedArray = Exclude<FnArg, number | boolean | FnObject>;

    /** Each number or boolean an object holds, by path, in its shape's order. */
    function leaves(t: EirType, path: string[] = []): { path: string[]; type: EirType }[] {
        if (t.k !== 'struct') return [{ path, type: t }];
        return lowered.structs.get(t.name)!.fields.flatMap(([n, ft]) => leaves(ft, [...path, n]));
    }

    function leafOf(o: FnObject, path: readonly string[]): number | boolean {
        return path.reduce<unknown>((cur, k) => (cur as FnObject)[k], o) as number | boolean;
    }

    const CTORS: Record<string, new (values: number[]) => TypedArray> = {
        f64: Float64Array, f32: Float32Array, i32: Int32Array, u32: Uint32Array, i16: Int16Array,
        u16: Uint16Array, i8: Int8Array, u8: Uint8Array, u8c: Uint8ClampedArray,
    };
    const C_ELEM: Record<string, string> = {
        f64: 'double', f32: 'float', i32: 'int32_t', u32: 'uint32_t', i16: 'int16_t',
        u16: 'uint16_t', i8: 'int8_t', u8: 'uint8_t', u8c: 'uint8_t',
    };

    /** The values JS and C most often disagree on, and some ordinary ones. */
    const EDGES = [
        0, -0, 1, -1, 0.5, -0.5, 1.5, -1.5, 2.5, -2.5, 0.49999999999999994, -0.49999999999999994,
        3, 7.25, -7.25, 1e308, -1e308, 5e-324, -5e-324, 2 ** 53, 1 / 3,
        31, 32, 33, -1 >>> 0, 2 ** 31, -(2 ** 31), 2 ** 32 + 5, -(2 ** 32) - 7, 2 ** 52 + 0.5, 3.4028235677973366e38,
        Infinity, -Infinity, NaN,
    ];

    /** A fixed stream, so a failure reproduces. */
    function* tuples(types: readonly EirType[]): Generator<FnArg[]> {
        let s = seed;
        const next = (): number => {
            s = (s + 0x6d2b79f5) | 0;
            let t = Math.imul(s ^ (s >>> 15), s | 1);
            t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
        for (let n = 0; n < calls; n++) {
            const number = (): number => (next() < 0.6
                ? EDGES[Math.floor(next() * EDGES.length)]!
                : (next() - 0.5) * 10 ** Math.floor(next() * 12 - 4));
            /** Now and then nothing, where the type may be: which of the two is even. */
            const NOTHING = Symbol('nothing');
            const nothing = (t: EirType): undefined | null | typeof NOTHING => (!t.nil || next() > 0.35 ? NOTHING
                : t.nil === 3 ? (next() < 0.5 ? undefined : null) : t.nil === 1 ? undefined : null);
            /** `o` as JS has it: a tuple is an array. */
            const real = (t: EirType, o: object): FnObject => (lowered.structs.get((t as { name: string }).name)!.tuple ? Object.assign([], o) as unknown : o) as FnObject;
            /** One of a family's types: its own fields, and each tag what its type says. */
            const ofFamily = (def: StructDef): FnObject => {
                const m = def.family![Math.floor(next() * def.family!.length)]!;
                return Object.fromEntries(m.fields.flatMap((n) => {
                    if (n in m.tags) return [[n, m.tags[n]!]];
                    if (m.optional.includes(n) && next() < 0.4) return [];
                    return [[n, value(m.types?.[n] ?? def.fields.find(([x]) => x === slotOf(m, n))![1])]];
                })) as FnObject;
            };
            const value = (ft: EirType): unknown => { const z = nothing(ft); return z !== NOTHING ? z : ft.k === 'struct' ? object(ft) : ft.k === 'bool' ? next() < 0.5
                : ft.k === 'set' || (ft.k === 'map' && !ft.table) ? collOf(ft) : ft.k === 'map' ? tableOf(ft) : ft.k === 'mix' ? value(ft.of[Math.floor(next() * ft.of.length)]!) : ft.k === 'buf' ? buf(ft.elem) : ft.k === 'obj' ? held(ft) : ft.k === 'list' ? listOf(ft) : ft.k === 'string' ? text() : number(); };
            const object = (t: EirType): FnObject => (lowered.structs.get((t as { name: string }).name)!.family ? ofFamily(lowered.structs.get((t as { name: string }).name)!) : plainObject(t));
            const plainObject = (t: EirType): FnObject => real(t, Object.fromEntries(lowered.structs.get((t as { name: string }).name)!
                .fields.map(([n, ft]) => { const z = nothing(ft); return [n, z !== NOTHING ? z : ft.k === 'struct' ? object(ft) : ft.k === 'bool' ? next() < 0.5
                    : ft.k === 'mix' || ft.k === 'map' || ft.k === 'set' ? value(ft) : ft.k === 'buf' ? buf(ft.elem) : ft.k === 'obj' ? (next() < 0.1 ? undefined : held(ft)) : ft.k === 'list' ? listOf(ft) : ft.k === 'string' ? text() : number()]; })));
            /** A Set or a Map of up to 5 entries. */
            const collOf = (t: EirType & { k: 'set' | 'map' }): unknown => {
                const n = Math.floor(next() * 6);
                if (t.k === 'set') return new Set(Array.from({ length: n }, () => value(t.key)));
                return new Map(Array.from({ length: n }, () => [value(t.key), value(t.value)] as const));
            };
            /** A plain object of up to 5 entries, among them array indices, which JS lists first. */
            const tableOf = (t: EirType & { k: 'map' }): FnObject => {
                const KEYS = t.key.k === 'f64' ? ['0', '7', '3', '-1', '1.5', '4294967295', '12'] : ['a', 'b', '10', '9', '01', '', 'é', 'abc', '4294967294', '-1', 'x y'];
                return Object.fromEntries(Array.from({ length: Math.floor(next() * 6) }, () => [KEYS[Math.floor(next() * KEYS.length)]!, value(t.value)])) as FnObject;
            };
            const buf = (elem: ArrayElem): FnObject => new CTORS[elem]!(Array.from({ length: Math.floor(next() * 9) }, number)) as unknown as FnObject;
            // Up to 8 numbers or objects, now and then a hole, or an element that is undefined, among them.
            const listOf = (t: EirType & { k: 'list' }): (number | string | FnObject | undefined)[] => {
                const xs: (number | string | FnObject | undefined)[] = [];
                const n = Math.floor(next() * 9);
                for (let i = 0; i < n; i++) {
                    const r = next();
                    // A hole in one that holds no undefined throws where it is read, which JS does later.
                    if (r < 0.12 && nativeElem(t.elem)) xs.length = i + 1;
                    else if (t.elem.k === 'obj') xs[i] = r < 0.17 ? undefined : held(t.elem);
                    else if (t.elem.k === 'string') xs[i] = r < 0.17 ? undefined : text();
                    else if (t.elem.k === 'f64' && !t.elem.nil) xs[i] = number();
                    else xs[i] = value(t.elem) as number;
                }
                return xs;
            };
            // Objects held by reference: now and then one the call holds already, by another argument or element.
            const pool = new Map<string, FnObject[]>();
            const held = (t: EirType & { k: 'obj' }): FnObject => {
                const mine = pool.get(t.name) ?? [];
                pool.set(t.name, mine);
                if (mine.length > 0 && next() < 0.25) return mine[Math.floor(next() * mine.length)]!;
                const o = object(t);
                mine.push(o);
                return o;
            };
            // Pieces UTF-16 is hard on: nothing, non-ASCII, a pair, lone halves, digits.
            const PIECES = ['', 'a', 'abc', 'Hello', ' ', 'ab ab', '0', '42', '-1.5', '1e21', 'é', '世界', '😀', '\uD800', '\uDC00', 'x\uD83D', 'AAAAA', 'b'];
            const text = (): string => Array.from({ length: Math.floor(next() * 4) }, () => PIECES[Math.floor(next() * PIECES.length)]!).join('');
            yield types.map((t): FnArg => {
                const z = nothing(t);
                if (z !== NOTHING) return z as unknown as FnArg;
                if (t.k === 'bool') return next() < 0.5;
                if (t.k === 'string') return text();
                if (t.k === 'obj') return (next() < 0.1 ? undefined : held(t)) as unknown as FnArg;
                if (t.k === 'list' && (t.elem.k !== 'f64' || t.elem.nil)) return listOf(t) as FnObject[];
                if (t.k === 'list') {
                    // Up to 8 numbers, now and then a hole among them.
                    const xs = Array.from({ length: Math.floor(next() * 9) }, number);
                    for (let i = 0; i < xs.length; i++) if (next() < 0.12) delete xs[i];
                    return xs;
                }
                if (t.k === 'struct') return object(t);
                if (t.k === 'buf') return buf(t.elem) as unknown as FnArg;
                if (t.k === 'mix' || t.k === 'map' || t.k === 'set') return value(t) as FnArg;
                if (t.k === 'array') return new CTORS[t.elem]!(Array.from({ length: Math.floor(next() * 9) }, number));
                return number();
            });
        }
    }

    /** A value as the harness writes it: 16 hex digits of the double, or 0/1. */
    function bits(v: number | boolean | undefined | null): string {
        if (v === undefined) return 'U';
        if (v === null) return 'L';
        if (typeof v === 'boolean') return v ? '1' : '0';
        // NaN has many encodings and ECMAScript does not say which one an operation
        // makes; every other value has one.
        if (Number.isNaN(v)) return 'nan';
        const b = Buffer.alloc(8);
        b.writeDoubleBE(v);
        return b.toString('hex');
    }

    /** Which of a family's types `o` is: one the interpreter made says, and JS's own is known by its tags and fields. */
    function kindOf(o: FnObject, def: StructDef): number {
        if (KIND in o) return o[KIND] as number;
        return Math.max(0, def.family!.findIndex((m) => Object.entries(m.tags).every(([n, v]) => o[n] === v)
            && Object.keys(o).every((n) => m.fields.includes(n)) && m.fields.every((n) => n in o || m.optional.includes(n))));
    }

    /** What `o` has in a field of its shape: under its own name for it, where JS made it. */
    function fieldIn(o: FnObject, def: StructDef, n: string): unknown {
        if (!def.family || KIND in o || n === KIND) return o[n];
        const own = keptIn(def.family[kindOf(o, def)]!, n);
        return own === null ? undefined : o[own];
    }
    /** The type of what `o` has there, where its own type has fewer than the shape. */
    function ownType(o: FnObject, def: StructDef, n: string): EirType | undefined {
        const m = def.family?.[kindOf(o, def)];
        return m?.types?.[keptIn(m, n) ?? n];
    }

    /** The one of a mix's types `v` is of. */
    function typeIn(v: unknown, t: EirType & { k: 'mix' }): EirType {
        return t.of.find((x) => (typeof v === 'number' ? x.k === 'f64' : typeof v === 'boolean' ? x.k === 'bool' : typeof v === 'string' ? x.k === 'string'
            : ArrayBuffer.isView(v) ? x.k === 'buf' : Array.isArray(v) ? (x.k === 'list' && (!nativeElem(x.elem) || v.every((y: unknown) => y === undefined || typeIn(y, { k: 'mix', of: [x.elem] }) !== undefined))) || (x.k === 'obj' && lowered.structs.get(x.name)!.tuple) : x.k === 'obj'))!;
    }

    /** Whether `t` holds objects by reference: a call taking one carries its objects in a table. */
    const holdsObjects = (t: EirType): boolean => t.k === 'obj' || t.k === 'mix' || t.k === 'map' || t.k === 'set' || (t.k === 'list' && (t.elem.k === 'obj' || !nativeElem(t.elem)));

    /**
     * A call as the harness reads it: the values, an array as its length then its elements. Objects held
     * by reference are numbers into a table given last, each object once, so one held twice is one.
     */
    function encode(args: readonly FnArg[], f?: EirFn): string {
        if (!f || !f.params.some((p) => holdsObjects(p.type))) {
            return args.map((a, i) => (a === undefined || a === null ? nilToken(a, f!.params[i]!.type) : f && f.params[i]!.type.k === 'list' && (f.params[i]!.type as { elem: EirType }).elem.k === 'string'
                ? textList(a as unknown as unknown[]) : encodePlain([a]))).join(' ');
        }
        // Every object the call reaches, each once, and every array an object's field holds, each once.
        const table = new Map<FnObject, number>();
        const shapes: string[] = [];
        const arrays = new Map<unknown[], number>();
        const arrayTypes: (EirType & { k: 'list' | 'buf' | 'map' | 'set' })[] = [];
        const kinds = [...lowered.structs.values()].filter((d) => d.boxed).map((d) => d.name);
        const any = (v: unknown, t: EirType & { k: 'mix' }): string => {
            if (v === undefined) return 'mU';
            if (v === null) return 'mL';
            const x = typeIn(v, t);
            switch (x.k) {
                case 'f64': return `mN${hexOf(v as number)}`;
                case 'bool': return `mB${v ? 1 : 0}`;
                case 'string': return `mT${unitsOf(v)}`;
                case 'obj': return `mO${ref(v, x)}`;
                default: return `mA${array(v as unknown[], x as EirType & { k: 'list' | 'buf' })}`;
            }
        };
        /** A table's entry's value, which its type says how to read. */
        const entry = (v: unknown, t: EirType): string => {
            if (t.k === 'mix') return any(v, t);
            if (v === undefined || v === null) return v === undefined ? 'mU' : 'mL';
            return t.k === 'obj' ? `mO${ref(v, t)}` : t.k === 'list' || t.k === 'buf' || t.k === 'map' || t.k === 'set' ? `mA${array(v as unknown[], t)}` : any(v, { k: 'mix', of: [t] });
        };
        const ref = (o: unknown, t: EirType): string => {
            if (o === undefined) return 'u';
            if (o === null) return 'n';
            let k = table.get(o as FnObject);
            if (k === undefined) {
                k = table.size;
                table.set(o as FnObject, k);
                shapes.push((t as { name: string }).name);
                const def = lowered.structs.get((t as { name: string }).name)!;
                for (const [n, ft] of def.fields) {
                    const v = fieldIn(o as FnObject, def, n);
                    const own = ownType(o as FnObject, def, n);
                    if (own) { entry(v, own); continue; }
                    if (ft.k === 'obj') ref(v, ft);
                    if (ft.k === 'mix') any(v, ft);
                    if ((ft.k === 'list' || ft.k === 'buf' || ft.k === 'map' || ft.k === 'set') && v !== undefined && v !== null) array(v as unknown[], ft);
                }
            }
            return String(k);
        };
        const array = (xs: unknown[], t: EirType & { k: 'list' | 'buf' | 'map' | 'set' }): string => {
            let k = arrays.get(xs);
            if (k === undefined) {
                k = arrays.size;
                arrays.set(xs, k);
                arrayTypes.push(t);
                if (t.k === 'map' || t.k === 'set') for (const [n, v] of entriesOf(xs, t)) { if (t.k === 'set' || !t.table) entry(n, t.key); if (t.k === 'map') entry(v, t.value); }
                if (t.k === 'list' && !nativeElem(t.elem)) for (const v of xs) entry(v, t.elem);
                if (t.k === 'list' && t.elem.k === 'obj') for (let j = 0; j < xs.length; j++) if (j in xs) ref(xs[j], t.elem);
            }
            return String(k);
        };
        const toks = args.map((a, i) => {
            const t = f.params[i]!.type;
            if (t.k === 'mix') return any(a, t);
            if (t.k === 'map' || t.k === 'set') return a === undefined ? 'q,u' : a === null ? 'q,n' : `q,${array(a as unknown as unknown[], t)}`;
            if (t.k !== 'obj' && (a === undefined || a === null)) return nilToken(a, t);
            if (t.k === 'obj') return `p,${ref(a, t)}`;
            if (t.k === 'list' && !nativeElem(t.elem)) return `q,${array(a as unknown as unknown[], t)}`;
            if (t.k === 'list' && t.elem.k === 'obj') {
                const xs = a as unknown as unknown[];
                return ['L', xs.length, ...Array.from({ length: xs.length }, (_, j) => (j in xs ? ref(xs[j], t.elem) : 'h'))].join(',');
            }
            if (t.k === 'list' && t.elem.k === 'string') return textList(a as unknown as unknown[]);
            return encodePlain([a]);
        });
        // An object: its shape's place among those held by reference, its field count, each field.
        const objects = [...table.keys()].flatMap((o, k) => {
            const def = lowered.structs.get(shapes[k]!)!;
            return [kinds.indexOf(def.name), def.fields.length, ...def.fields.map(([n, ft]) => {
                const v = fieldIn(o, def, n);
                if (n === KIND) return hexOf(kindOf(o, def));
                const own = ownType(o, def, n);
                if (own) return entry(v, own);
                if (ft.k === 'mix') return any(v, ft);
                if (ft.k === 'bool') return v === undefined ? 'U' : v === null ? 'L' : v ? 'Y' : 'N';
                if (ft.k !== 'string' && ft.k !== 'f64' && v === null) return 'n';
                if ((ft.k === 'list' || ft.k === 'buf' || ft.k === 'map' || ft.k === 'set') && v === undefined) return 'u';
                if (ft.k === 'obj') return v === undefined ? 'u' : `o${ref(v, ft)}`;
                if (ft.k === 'list' || ft.k === 'buf' || ft.k === 'map' || ft.k === 'set') return `l${array(v as unknown[], ft)}`;
                // A string by its code units, each in hex: t41.42 is "AB", t alone is "".
                if (ft.k === 'string') return unitsOf(v);
                return hexOf(v as number);
            })];
        });
        // An array: n of numbers or o of objects, its length, each element (h a hole, u undefined).
        const lists = [...arrays.keys()].flatMap((xs, k) => {
            const t = arrayTypes[k]!;
            if (t.k === 'map' || t.k === 'set') {
                const all = entriesOf(xs, t);
                return [String.fromCharCode(65 + tableKinds().indexOf(collKind(t))), all.length, ...all.flatMap(([n, v]) => [entry(n, t.key), t.k === 'map' ? entry(v, t.value) : 'mU'])];
            }
            if (t.k === 'buf') return [String(KINDS.indexOf(t.elem)), xs.length, ...Array.from(xs as ArrayLike<number>, hexOf)];
            if (!nativeElem(t.elem)) return ['a', xs.length, ...Array.from({ length: xs.length }, (_, j) => (j in xs ? entry(xs[j], t.elem) : 'h'))];
            return [t.elem.k === 'obj' ? 'o' : t.elem.k === 'string' ? 's' : 'n', xs.length, ...Array.from({ length: xs.length }, (_, j) => (!(j in xs) ? 'h'
                : t.elem.k === 'obj' ? ref(xs[j], t.elem) : t.elem.k === 'string' ? unitsOf(xs[j]) : hexOf(xs[j] as number)))];
        });
        return [...toks, ['T', table.size, ...objects].join(','), ['A', arrays.size, ...lists].join(',')].join(' ');
    }

    /** The kinds of Set, Map and table that cross, by which the harness names one: 'A' the first. */
    function tableKinds(): string[] {
        return crossing(lowered.exports.map((n) => lowered.fns.get(n)!), lowered.structs);
    }

    /** The entries of a Set, a Map or a table, as JS holds one or as the interpreter does, a Set's its elements. */
    function entriesOf(c: unknown, t: EirType & { k: 'set' | 'map' }): (readonly [unknown, unknown])[] {
        if (c instanceof EirColl) return c.keys.flatMap((k, i) => (c.live[i] ? [[k, c.values[i]] as const] : []));
        if (c instanceof Set) return [...c].map((k) => [k, undefined] as const);
        if (c instanceof Map) return [...c];
        return Object.entries(c as object).map(([k, v]) => [t.key.k === 'f64' ? Number(k) : k, v] as const);
    }

    /** A string as the harness reads it: t and its code units in hex, dot apart (t41.42 is "AB"), u undefined. */
    function unitsOf(v: unknown): string {
        if (v === undefined) return 'u';
        if (v === null) return 'n';
        const t = v as string;
        return `t${Array.from({ length: t.length }, (_, i) => t.charCodeAt(i).toString(16)).join('.')}`;
    }

    /** undefined or null where a value of type `t` may be it, as the harness reads one. */
    function nilToken(v: undefined | null, t: EirType): string {
        return t.k === 'f64' ? hexOf(v as never) : t.k === 'bool' ? (v === undefined ? '2' : '3') : v === undefined ? 'u' : 'n';
    }

    /** An array of strings: S, its length, each element (h a hole). */
    function textList(xs: unknown[]): string {
        return ['S', xs.length, ...Array.from({ length: xs.length }, (_, j) => (j in xs ? unitsOf(xs[j]) : 'h'))].join(',');
    }

    function encodePlain(args: readonly FnArg[]): string {
        return args.map((a) => (typeof a === 'boolean' ? (a ? '1' : '0')
            : typeof a === 'string' ? ['t', a.length, ...Array.from({ length: a.length }, (_, i) => a.charCodeAt(i).toString(16))].join(',')
            : Array.isArray(a) ? ['l', a.length, ...Array.from({ length: a.length }, (_, i) => (i in a ? hexOf(a[i] as number) : 'h'))].join(',')
            : typeof a === 'number' ? hexOf(a)
                : isArray(a) ? [a.length, ...Array.from(a as ArrayLike<number>, hexOf)].join(',')
                    : ['o', ...flat(a).map((v) => hexOf(Number(v)))].join(','))).join(' ');
    }

    /** An object's numbers and booleans, in its shape's order: what the harness reads and prints. */
    function flat(o: FnObject, known?: EirType): (number | boolean)[] {
        if (known) return leaves(known).map((l) => leafOf(o, l.path));
        const shape = Object.keys(o).sort().join();
        const t = [...lowered.structs.values()].find((d) => d.fields.map(([n]) => n).sort().join() === shape)!;
        return leaves({ k: 'struct', name: t.name }).map((l) => leafOf(o, l.path));
    }

    function shown(v: number | boolean | string | number[] | FnObject | undefined): string {
        if (v === undefined) return 'void';
        // An array: its elements (h for a hole), then its keys that are not indices, first written first.
        if (Array.isArray(v)) {
            const elems = Array.from({ length: v.length }, (_, i) => (i in v ? bits(v[i]!) : 'h'));
            const props = Object.keys(v).filter((k) => !(String(Number(k) >>> 0) === k && Number(k) < 4294967295))
                .map((k) => `${bits(Number(k))}:${bits((v as unknown as Record<string, number>)[k]!)}`);
            return `[${elems.join(',')}${props.length > 0 ? `|${props.join(',')}` : ''}]`;
        }
        // A string by its code units: a lone surrogate is one, as it is in JS.
        if (typeof v === 'string') return `s:${Array.from({ length: v.length }, (_, i) => v.charCodeAt(i).toString(16).padStart(4, '0')).join('')}`;
        return typeof v === 'object' ? `{${flat(v).map((x) => bits(Number(x))).join(',')}}` : bits(v);
    }

    /** What a call answered, and every array and object it was given, after it. */
    function decode(result: Answer | 'throw' | Error, args: readonly FnArg[], f?: EirFn): string {
        if (!f) {
            return [result === 'throw' ? 'throw' : shown(result as never), ...args.filter((a) => typeof a === 'object')
                .map((a) => (isArray(a) ? `[${Array.from(a as ArrayLike<number>, bits).join(',')}]` : shown(a as FnObject | number[])))].join(' ');
        }
        // Each object held by reference, and each array, numbered where first seen: the answer first, then each
        // argument in turn, an object's fields as they come. One held twice shows once, then by its number.
        const seen = new Map<FnObject, number>();
        const seenLists = new Map<unknown, number>();
        const typed = (v: unknown, t: EirType): string => {
            if (t.k === 'struct') return `{${flat(v as FnObject, t).map((x) => (x === undefined || x === null ? bits(x) : bits(Number(x)))).join(',')}}`;
            if (t.k === 'mix') return v === undefined ? 'U' : v === null ? 'L' : typed(v, typeIn(v, t));
            // A field its own type has none of.
            if (v === undefined && (t.k === 'list' || t.k === 'buf' || t.k === 'map' || t.k === 'set')) return 'u';
            if (v === undefined && (t.k === 'f64' || t.k === 'bool')) return 'U';
            if (v === null) return t.k === 'f64' || t.k === 'bool' ? 'L' : 'n';
            if (v === undefined && t.nil) return t.k === 'f64' || t.k === 'bool' ? 'U' : 'u';
            if (t.k === 'obj') {
                if (v === undefined) return 'u';
                const o = v as FnObject;
                const k = seen.get(o);
                if (k !== undefined) return `#${k}`;
                seen.set(o, seen.size);
                const at = seen.size - 1;
                const def = lowered.structs.get(t.name)!;
                return `#${at}{${def.fields.filter(([n]) => n !== KIND).map(([n, ft]) => { const x = fieldIn(o, def, n); return (ft.k === 'mix' || ft.k === 'obj' || ft.k === 'list' || ft.k === 'buf' || ft.k === 'map' || ft.k === 'set' ? typed(x, ft)
                    : ft.k === 'string' || x === undefined || x === null ? typed(x, ft) : bits(Number(x))); }).join(',')}}`;
            }
            if (t.k === 'list') {
                const k = seenLists.get(v);
                if (k !== undefined) return `@${k}`;
                seenLists.set(v, seenLists.size);
                const at = seenLists.size - 1;
                const xs = v as unknown as Record<string, unknown> & unknown[];
                const one = (x: unknown): string => (t.elem.k === 'f64' ? bits(x as number) : typed(x, t.elem));
                const elems = Array.from({ length: xs.length }, (_, i) => (i in xs ? one(xs[i]) : 'h'));
                const props = Object.keys(xs).filter((k) => !(String(Number(k) >>> 0) === k && Number(k) < 4294967295))
                    .map((k) => `${bits(Number(k))}:${one(xs[k])}`);
                return `@${at}[${elems.join(',')}${props.length > 0 ? `|${props.join(',')}` : ''}]`;
            }
            if (t.k === 'map' || t.k === 'set') {
                const k = seenLists.get(v);
                if (k !== undefined) return `@${k}`;
                seenLists.set(v, seenLists.size);
                const at = seenLists.size - 1;
                return `@${at}{${entriesOf(v, t).map(([n, x]) => `${t.key.k === 'f64' ? bits(n as number) : typed(n, t.key)}=${t.k === 'map' ? typed(x, t.value) : ''}`).join(',')}}`;
            }
            if (t.k === 'buf') {
                const k = seenLists.get(v);
                if (k !== undefined) return `@${k}`;
                seenLists.set(v, seenLists.size);
                return `@${seenLists.size - 1}[${Array.from(v as ArrayLike<number>, bits).join(',')}]`;
            }
            if (t.k === 'array') return `[${Array.from(v as ArrayLike<number>, bits).join(',')}]`;
            if (t.k === 'void') return 'void';
            if (t.k === 'string' && v === undefined) return 'u';
            return shown(v as never);
        };
        const head = result === 'throw' ? 'throw' : result instanceof Error ? `throw:${shown((result as Error & { said: string }).said)}` : typed(result, f.ret);
        const after = f.params.flatMap((p, i) => (['list', 'struct', 'array', 'buf', 'obj', 'mix', 'map', 'set'].includes(p.type.k) ? [typed(args[i], p.type)] : []));
        return [head, ...after].join(' ');
    }

    function hexOf(v: number): string {
        // The two patterns nil.h holds undefined and null as.
        if (v === undefined) return '7ff8000000000bae';
        if (v === null) return '7ff8000000000baf';
        return Number.isNaN(v) ? '7ff8000000000000' : bits(v);
    }

    function harness(fns: readonly EirFn[], refs: Refs): string {
        const strings = refs.strings;
        const objects = refs.objects || refs.objectLists;
        // A module with arrays of strings may throw (a method of undefined) without any object.
        const throws = objects || refs.nilStrings || refs.bufs;
        const boxed = [...lowered.structs.values()].filter((d) => d.boxed);
        // The shapes a call hands over or answers: the rest are the module's own, a class's among them.
        const crossing = new Set<string>();
        const mixes = new Map<string, EirType & { k: 'mix' }>();
        const mixName = (t: EirType): string => `showany_${[...mixes.keys()].indexOf(typeName(withNil(t, 0)))}`;
        const tables = new Map<string, EirType & { k: 'map' | 'set' }>();
        const alists = new Map<string, EirType & { k: 'list' }>();
        const alistName = (t: EirType): string => `showalist_${[...alists.keys()].indexOf(typeName(withNil(t, 0)))}`;
        const tableName = (t: EirType): string => `showtable_${[...tables.keys()].indexOf(typeName(withNil(t, 0)))}`;
        /** The statement that shows `v` of type `t`. */
        const showOf = (t: EirType, v: string): string => (t.k === 'mix' ? `${mixName(t)}(${v});` : t.k === 'map' || t.k === 'set' ? `${tableName(t)}(${v});` : t.k === 'obj' ? `show_${t.name}((es_s_${t.name} *)${v});`
            : t.k === 'string' ? `showstr(${v});` : t.k === 'buf' ? `showbuf(${KINDS.indexOf(t.elem)}, ${v});` : t.k === 'bool' ? `if (${v} > 1) showflag(${v}); else printf("%d", ${v});`
                : t.k === 'list' ? (!nativeElem(t.elem) ? `${alistName(t)}(${v});` : t.elem.k === 'obj' ? `showl_${t.elem.name}(${v});` : t.elem.k === 'string' ? `showslist(${v});` : `showlist(${v});`) : `hex(${v});`);
        /** The same of `v`, an es_any that holds a `t`. */
        const showBoxed = (t: EirType, v: string): string => `{ ${t.k === 'mix' ? `es_any x = ${v}; ${showOf(t, 'x')}` : t.k === 'f64' ? `hex(es_any_to_num(${v}));` : t.k === 'bool' ? `int x = es_any_to_bool(${v}); ${showOf(t, 'x')}`
            : t.k === 'string' ? `showstr(es_any_to_str(${v}));` : showOf(t, `(${cType(t)})es_any_to_ref(${v})`)} }`;
        const cross = (t: EirType): void => {
            if (t.k === 'list') cross(t.elem);
            if (t.k === 'list' && !nativeElem(t.elem) && !alists.has(typeName(withNil(t, 0)))) alists.set(typeName(withNil(t, 0)), t);
            if ((t.k === 'map' || t.k === 'set') && !tables.has(typeName(withNil(t, 0)))) { tables.set(typeName(withNil(t, 0)), t); cross(t.key); if (t.k === 'map') cross(t.value); }
            if (t.k === 'mix' && !mixes.has(typeName(withNil(t, 0)))) { mixes.set(typeName(withNil(t, 0)), t); t.of.forEach(cross); }
            if ((t.k !== 'obj' && t.k !== 'struct') || crossing.has(t.name)) return;
            crossing.add(t.name);
            for (const [, ft] of lowered.structs.get(t.name)!.fields) cross(ft);
        };
        for (const f of fns) { cross(f.ret); f.params.forEach((p) => cross(p.type)); }
        const shownShapes = boxed.filter((d) => crossing.has(d.name));
        const cases = fns.map((f, k) => {
            const setup: string[] = [];
            const after: string[] = [];
            const table = f.params.some((p) => holdsObjects(p.type));
            if (table) setup.push(`mktable(tok[${f.params.length + 1}]); mkarrays(tok[${f.params.length + 2}]);`);
            const args = f.params.map((p, i) => {
                const tok = `tok[${i + 1}]`;
                if (p.type.k === 'bool') return `atoi(${tok})`;
                if (p.type.k === 'obj') {
                    after.push(`printf(" "); show_${p.type.name}(o${i});`);
                    setup.push(`es_s_${p.type.name} *o${i} = (es_s_${p.type.name} *)objarg(${tok});`);
                    return `o${i}`;
                }
                if (p.type.k === 'list' && !nativeElem(p.type.elem)) {
                    setup.push(`es_alist *l${i} = (es_alist *)(niltok(${tok}[2]) || niltok(${tok}[0]) ? niltok(${tok}[0]) ? niltok(${tok}[0]) : niltok(${tok}[2]) : arr[atoi(${tok} + 2)]);`);
                    after.push(`printf(" "); ${alistName(p.type)}(l${i});`);
                    return `l${i}`;
                }
                if (p.type.k === 'map' || p.type.k === 'set') {
                    const T = collC(p.type);
                    setup.push(`${T} *l${i} = (${T} *)(niltok(${tok}[2]) ? niltok(${tok}[2]) : arr[atoi(${tok} + 2)]);`);
                    after.push(`printf(" "); ${tableName(p.type)}(l${i});`);
                    return `l${i}`;
                }
                if (p.type.k === 'mix') {
                    setup.push(`es_any v${i} = mkany(${tok} + 1);`);
                    after.push(`printf(" "); ${mixName(p.type)}(v${i}); es_any_release(v${i});`);
                    return `v${i}`;
                }
                if (p.type.k === 'buf') {
                    setup.push(`es_buf *l${i} = mkbuf(${KINDS.indexOf(p.type.elem)}, ${tok});`);
                    after.push(`printf(" "); showbuf(${KINDS.indexOf(p.type.elem)}, l${i}); es_buf_drop(l${i});`);
                    return `l${i}`;
                }
                if (p.type.k === 'list' && p.type.elem.k === 'string') {
                    setup.push(`es_slist *l${i} = mkslist(${tok});`);
                    after.push(`printf(" "); showslist(l${i}); es_slist_drop(l${i});`);
                    return `l${i}`;
                }
                if (p.type.k === 'list' && p.type.elem.k === 'obj') {
                    setup.push(`es_olist *l${i} = mkolist(${tok});`);
                    after.push(`printf(" "); showl_${(p.type.elem as { name: string }).name}(l${i}); es_olist_drop(l${i});`);
                    return `l${i}`;
                }
                if (p.type.k === 'string') {
                    setup.push(`es_str *t${i} = mkstr(${tok});`);
                    after.push(`es_str_drop(t${i});`);
                    return `t${i}`;
                }
                if (p.type.k === 'list') {
                    setup.push(`es_list *l${i} = mklist(${tok});`);
                    after.push(`printf(" "); showlist(l${i}); es_list_drop(l${i});`);
                    return `l${i}`;
                }
                if (p.type.k === 'struct') {
                    const T = `es_s_${p.type.name}`;
                    const ls = leaves(p.type);
                    setup.push(`${T} s${i}; uint32_t n${i} = 0; free(vec(${tok} + 1, 1, &n${i}));`,
                        ...ls.map((l, j) => `s${i}.${l.path.join('.')} = ${l.type.k === 'bool' ? `${l.type.nil ? `nilbool(vals[${j}])` : `vals[${j}] != 0.0`}` : `vals[${j}]`};`));
                    after.push(`printf(" {"); ${ls.map((l, j) => `${j ? 'printf(","); ' : ''}${l.type.k === 'bool' ? `${l.type.nil ? 'showflag' : 'hex'}(s${i}.${l.path.join('.')}${l.type.nil ? '' : ' ? 1.0 : 0.0'})` : `hex(s${i}.${l.path.join('.')})`};`).join(' ')} printf("}");`);
                    return `&s${i}`;
                }
                if (p.type.k !== 'array') return `d(${tok})`;
                const T = C_ELEM[p.type.elem]!;
                setup.push(`uint32_t n${i} = 0; ${T} *a${i} = (${T} *)vec(${tok}, sizeof(${T}), &n${i});`,
                    `{ uint32_t j; for (j = 0; j < n${i}; j++) a${i}[j] = (${T})vals[j]; }`);
                after.push(`printf(" ["); { uint32_t j; for (j = 0; j < n${i}; j++) { if (j) printf(","); hex((double)a${i}[j]); } } printf("]"); free(a${i});`);
                return `a${i}, n${i}`;
            });
            const call = `${f.name}(${args.join(', ')})`;
            // The answer held, then shown unless the call threw: then it is no value.
            const ret = f.ret;
            const [held, show] = ((): [string, string] => {
                switch (ret.k) {
                    case 'map': case 'set': return [`${collC(ret)} *r = ${call};`, `${tableName(ret)}(r); ${collC(ret)}_drop(r);`];
                    case 'mix': return [`es_any r = ${call};`, `${mixName(ret)}(r); es_any_release(r);`];
                    case 'buf': return [`es_buf *r = ${call};`, `showbuf(${KINDS.indexOf(ret.elem)}, r); es_buf_drop(r);`];
                    case 'bool': return [`int r = ${call};`, ret.nil ? 'printf("%s", r == 2 ? "U" : r == 3 ? "L" : r ? "1" : "0");' : 'printf("%d", r ? 1 : 0);'];
                    case 'void': return [`${call};`, 'printf("void");'];
                    case 'list':
                        if (!nativeElem(ret.elem)) return [`es_alist *r = ${call};`, `${alistName(ret)}(r); es_alist_drop(r);`];
                        return ret.elem.k === 'obj'
                            ? [`es_olist *r = ${call};`, `showl_${ret.elem.name}(r); es_olist_drop(r);`]
                            : ret.elem.k === 'string' ? [`es_slist *r = ${call};`, 'showslist(r); es_slist_drop(r);']
                                : [`es_list *r = ${call};`, 'showlist(r); es_list_drop(r);'];
                    case 'obj': return [`es_s_${ret.name} *r = ${call};`, `show_${ret.name}(r); es_obj_drop(r);`];
                    case 'string':
                        return [`es_str *r = ${call};`, 'showstr(r); es_str_drop(r);'];
                    case 'struct': {
                        const ls = leaves(ret);
                        return [`es_s_${ret.name} r = ${call};`, `printf("{"); ${ls.map((l, j) => `${j ? 'printf(","); ' : ''}${l.type.k === 'bool' ? `${l.type.nil ? 'showflag' : 'hex'}(r.${l.path.join('.')}${l.type.nil ? '' : ' ? 1.0 : 0.0'})` : `hex(r.${l.path.join('.')})`};`).join(' ')} printf("}");`];
                    }
                    default: return [`double r = ${call};`, 'hex(r);'];
                }
            })();
            const print = throws ? `{ ${held} { int es_t = es_take_thrown(); ${refs.errors ? 'if (es_t == 7) showthrown(); else ' : ''}if (es_t) printf("throw"); else { ${show} } } }` : `{ ${held} ${show} }`;
            const drop = table ? ' droptables();' : '';
            return `        case ${k}: { nseen = 0; nlseen = 0; ${setup.join(' ')} ${print} ${after.join(' ')}${drop} printf("\\n"); break; }`;
        });
        return `/* Test scaffolding, not compiler output. */
    /* Not what is tested, and read once a call: optimising it took as long as the module. */
    #if defined(__GNUC__) && !defined(__clang__)
    #pragma GCC optimize ("O0")
    #endif
    #include <stdio.h>
    #include <stdlib.h>
    #include <string.h>
    #include "module.h"

    static inline double d(const char *s) { unsigned long long u = strtoull(s, NULL, 16); double v; memcpy(&v, &u, 8); return v; }
    static inline void hex(double v) {
        unsigned long long u;
        memcpy(&u, &v, 8);
        if (u == 0x7ff8000000000baeull) { printf("U"); return; }
        if (u == 0x7ff8000000000bafull) { printf("L"); return; }
        if (v != v) { printf("nan"); return; }
        printf("%08x%08x", (unsigned)(u >> 32), (unsigned)(u & 0xffffffffu));
    }
    static __attribute__((unused)) int nilbool(double v) { unsigned long long u; memcpy(&u, &v, 8); return u == 0x7ff8000000000baeull ? 2 : u == 0x7ff8000000000bafull ? 3 : v != 0.0; }
    static __attribute__((unused)) void showflag(int b) { if (b == 2) printf("U"); else if (b == 3) printf("L"); else hex(b ? 1.0 : 0.0); }
    /* undefined and null as every counted value but a string holds them (ref.h). */
    static __attribute__((unused)) int shownil(const void *p) { if ((uintptr_t)p == 16u) { printf("u"); return 1; } if ((uintptr_t)p == 8u) { printf("n"); return 1; } return 0; }
    static __attribute__((unused)) void *niltok(char c) { return (void *)(uintptr_t)(c == 'u' ? 16u : c == 'n' ? 8u : 0u); }
    static double vals[64];
    /* The objects and arrays a call's answer and arguments show, numbered where first seen. */
    static __attribute__((unused)) void *seen[1024], *lseen[1024];
    static int nseen, nlseen;
    static __attribute__((unused)) int seen_in(void **at, int *n, void *o) { int k; for (k = 0; k < *n; k++) if (at[k] == o) return k; at[*n] = o; return -1 - (*n)++; }
    ${strings ? `/* A string by its code units, u for undefined (an array's element that is not there). */
    static __attribute__((unused)) void showstr(es_str *r) {
        uint32_t j;
        if (r == es_str_undefined()) { printf("u"); return; }
        if (r == es_str_null()) { printf("n"); return; }
        printf("s:");
        for (j = 0; j < es_str_length(r); j++) printf("%04x", (unsigned)es_str_data(r)[j]);
    }
    /* "t41.42" as a new string, its code units in hex; "u" undefined. The caller lets go of it. */
    static __attribute__((unused)) es_str *units_of(char *q) {
        uint16_t units[256];
        uint32_t n = 0, i;
        es_str *str;
        if (*q == 'u') return es_str_undefined();
        if (*q == 'n') return es_str_null();
        q++;
        while (*q && *q != ',' && *q != ' ' && *q != '\\n' && n < 256u) { units[n++] = (uint16_t)strtoul(q, &q, 16); if (*q == '.') q++; }
        str = es_str_make(n);
        for (i = 0; i < n; i++) es_str_data(str)[i] = units[i];
        return str;
    }
` : ''}
    ${refs.bufs ? `/* "n,e0,..." as a typed array of kind k the call borrows. */
    static __attribute__((unused)) es_buf *mkbuf(int k, char *s) {
        uint32_t n = (uint32_t)strtoul(s, NULL, 10), j = 0;
        es_buf *r = (es_buf *)niltok(*s);
        char *p = strchr(s, ',');
        if (r) return r;
        r = es_buf_make((uint32_t)k, n);
        while (p && j < n) { es_buf_put(k, r->data, j++, d(p + 1)); p = strchr(p + 1, ','); }
        return r;
    }
    static __attribute__((unused)) void showbuf(int kind, es_buf *l) {
        uint32_t j;
        int k;
        if (shownil(l)) return;
        k = seen_in(lseen, &nlseen, l);
        if (k >= 0) { printf("@%d", k); return; }
        printf("@%d[", -1 - k);
        for (j = 0; j < l->len; j++) { if (j) printf(","); hex(es_buf_at(kind, l->data, j)); }
        printf("]");
    }
` : ''}
    ${refs.stringLists ? `/* "S,n,t41,h,u,..." as an array of strings the call borrows: h a hole, u undefined. */
    static __attribute__((unused)) es_slist *mkslist(char *s) {
        if (niltok(*s)) return (es_slist *)niltok(*s);
        uint32_t n = (uint32_t)strtoul(s + 2, NULL, 10), k = 0;
        es_slist *r = es_slist_alloc(n);
        char *p = strchr(s + 2, ',');
        while (p && k < n) {
            if (p[1] != 'h') { es_str *e = units_of(p + 1); es_slist_put(r, k, e); es_str_drop(e); }
            k++;
            p = strchr(p + 1, ',');
        }
        return r;
    }
    static __attribute__((unused)) void showslist(es_slist *l) {
        uint32_t j;
        int k;
        if (shownil(l)) return;
        k = seen_in(lseen, &nlseen, l);
        if (k >= 0) { printf("@%d", k); return; }
        printf("@%d[", -1 - k);
        for (j = 0; j < es_slist_size(l); j++) { if (j) printf(","); if (!es_slist_data(l)[j]) printf("h"); else showstr(es_slist_data(l)[j]); }
        for (j = 0; j < es_slist_props(l); j++) { printf(j ? "," : "|"); hex(es_slist_prop_key(l, j)); printf(":"); showstr(es_slist_prop_value(l, j)); }
        printf("]");
    }
` : ''}
    ${strings ? `/* "t,n,u0,u1,..." as a string the call borrows. */
    static inline es_str *mkstr(char *s) {
        if (*s == 'u' || *s == 'n') return units_of(s);
        uint32_t n = (uint32_t)strtoul(s + 2, NULL, 10), k = 0;
        es_str *r = es_str_make(n);
        char *p = strchr(s + 2, ',');
        while (p && k < n) { es_str_data(r)[k++] = (uint16_t)strtoul(p + 1, NULL, 16); p = strchr(p + 1, ','); }
        return r;
    }
` : ''}
    ${refs.lists ? `/* "l,n,e0,h,..." as an array the call borrows: h a hole. */
    static __attribute__((unused)) es_list *mklist(char *s) {
        if (niltok(*s)) return (es_list *)niltok(*s);
        uint32_t n = (uint32_t)strtoul(s + 2, NULL, 10), k = 0;
        es_list *r = es_list_alloc(n);
        char *p = strchr(s + 2, ',');
        while (p && k < n) { es_list_data(r)[k++] = p[1] == 'h' ? es_hole() : d(p + 1); p = strchr(p + 1, ','); }
        return r;
    }
    static inline void showlist(es_list *l) {
        uint32_t j;
        int k;
        if (shownil(l)) return;
        k = seen_in(lseen, &nlseen, l);
        if (k >= 0) { printf("@%d", k); return; }
        printf("@%d[", -1 - k);
        for (j = 0; j < es_list_size(l); j++) { if (j) printf(","); if (es_is_hole(es_list_data(l)[j])) printf("h"); else hex(es_list_data(l)[j]); }
        for (j = 0; j < es_list_props(l); j++) { printf(j ? "," : "|"); hex(es_list_prop_key(l, j)); printf(":"); hex(es_list_prop_value(l, j)); }
        printf("]");
    }` : ''}
    ${objects ? `/* The objects a call holds, from "T,count,(kind,k,v0,...)*": k fields each of the kind-th shape,
       Y/N a boolean, oK the table's object K, u undefined, lK the arrays table's array K. */
    ${refs.mixes ? 'static __attribute__((unused)) es_any mkany(char *q);\n    static es_any *pend_any[1024]; static char *pend_text[1024]; static int npendany;' : ''}
    static __attribute__((unused)) int strfield(int kind, int j) { return ${boxed.flatMap((x, i) => x.fields.flatMap(([, ft], j) => (ft.k === 'string' ? [`(kind == ${i} && j == ${j})`] : []))).join(' || ') || '(void)kind, (void)j, 0'}; }
    static void *ob[256];
    static int nob;
    static int pend_ob[1024], pend_field[1024], pend_to[1024];
    static char pend_kind[1024];
    static int npend;
    static __attribute__((unused)) void mktable(char *s) {
        char *p = strchr(s, ',');
        int count = atoi(p + 1), i, j;
        nob = 0;
        npend = 0;
${refs.mixes ? '        npendany = 0;\n' : ''}        p = strchr(p + 1, ',');
        for (i = 0; i < count && p; i++) {
            int kind = atoi(p + 1), k;
            unsigned char *o;
            p = strchr(p + 1, ',');
            k = atoi(p + 1);
            o = (unsigned char *)es_obj_new((uint32_t)k, (uint32_t)kind);
            p = strchr(p + 1, ',');
            for (j = 0; j < k && p; j++) {
                if (p[1] == 'Y' || p[1] == 'N' || p[1] == 'U' || p[1] == 'L') { int64_t b = p[1] == 'Y' ? 1 : p[1] == 'U' ? 2 : p[1] == 'L' ? 3 : 0; memcpy(o + 16 + 8 * j, &b, 8); }
${refs.mixes ? `                else if (p[1] == 'm') { pend_any[npendany] = (es_any *)(void *)(o + 16 + 8 * j); pend_text[npendany++] = p + 2; }
` : ''}${refs.strings ? `                else if (p[1] == 't' || ((p[1] == 'u' || p[1] == 'n') && strfield(kind, j))) {
                    /* t41.42: the code units in hex, put in the field (which counts it), then let go of here. */
                    es_str *str = units_of(p + 1);
                    es_obj_put_str(o, (uint32_t)j, str);
                    es_str_drop(str);
                }
` : ''}
                else if (p[1] == 'o' || p[1] == 'u' || p[1] == 'n' || p[1] == 'l') {
                    pend_ob[npend] = nob; pend_field[npend] = j; pend_kind[npend] = p[1];
                    pend_to[npend++] = p[1] == 'u' ? -1 : p[1] == 'n' ? -2 : atoi(p + 2);
                }
                else { double v = d(p + 1); memcpy(o + 16 + 8 * j, &v, 8); }
                p = strchr(p + 1, ',');
            }
            ob[nob++] = o;
        }
    }
    /* The arrays objects' fields hold, from "A,count,(n|o,len,e0,...)*", then each field that holds one or an object set. */
    static __attribute__((unused)) void *arr[256];
    static __attribute__((unused)) char arrkind[256];
    static __attribute__((unused)) int narr;
    static __attribute__((unused)) char *pend_tab[256];
${tableKinds().map((K, i) => `    /* "n,key,value,..." into the table arr[at]. */
    static __attribute__((unused)) void filltab_${i}(int at) {
        char *p = pend_tab[at];
        uint32_t n = (uint32_t)strtoul(p + 1, NULL, 10);
        while (n-- > 0) {
            union { unsigned char at[16]; double n[2]; es_obj *p[2]; int b[4]; uint64_t u[2]; } e;
            char *q;
            memset(&e, 0, sizeof e);
            p = strchr(p + 1, ',');
            ${K[0] === 's' ? 'e.p[0] = (es_obj *)(void *)units_of(p + 3);' : K[0] === 'm' ? 'e.u[0] = mkany(p + 2);' : K[0] === 'o' ? "e.p[0] = (es_obj *)(p[2] == 'U' ? niltok('u') : p[2] == 'L' ? niltok('n') : ob[atoi(p + 3)]);" : 'e.n[0] = d(p + 3);'}
            q = p = strchr(p + 1, ',');
            q += 2;
            { void *v = *q == 'U' ? niltok('u') : *q == 'L' ? niltok('n') : *q == 'O' ? ob[atoi(q + 1)] : *q == 'A' ? arr[atoi(q + 1)] : NULL; (void)v;
            ${K[1] === 'n' ? "e.n[1] = *q == 'U' ? ES_NUM_UNDEF : *q == 'L' ? ES_NUM_NULL : d(q + 1);" : K[1] === 'b' ? "e.b[2] = *q == 'U' ? 2 : *q == 'L' ? 3 : q[1] == '1';"
            : K[1] === 's' ? "e.p[sizeof(void *) == 8 ? 1 : 2] = (es_obj *)(void *)(*q == 'U' ? es_str_undefined() : *q == 'L' ? es_str_null() : units_of(q + 1));" : K[1] === 'm' ? 'e.u[1] = mkany(q);' : 'memcpy(e.at + 8, &v, sizeof v);'} }
            ${nameOf(K)}_put((${nameOf(K)} *)arr[at], e.at);
            ${K[0] === 'm' ? 'es_any_release(e.u[0]);' : ''}
            ${K[0] === 's' ? 'es_str_drop((es_str *)(void *)e.p[0]);' : ''}${K[1] === 's' ? 'es_str_drop((es_str *)(void *)e.p[sizeof(void *) == 8 ? 1 : 2]);' : K[1] === 'm' ? 'es_any_release(e.u[1]);' : ''}
        }
    }
`).join('')}    static __attribute__((unused)) void mkarrays(char *s) {
        char *p = strchr(s, ',');
        int count = atoi(p + 1), i;
        narr = 0;
        p = strchr(p + 1, ',');
        for (i = 0; i < count && p; i++) {
            char kind = p[1];
            uint32_t n, k;
            (void)n;
${tableKinds().map((_, i) => `            if (kind == '${String.fromCharCode(65 + i)}') { p = strchr(p + 1, ','); arr[narr] = ${nameOf(_)}_make(); pend_tab[narr] = p; for (k = 0, n = (uint32_t)strtoul(p + 1, NULL, 10); k < 2u * n; k++) p = strchr(p + 1, ','); arrkind[narr++] = kind; p = strchr(p + 1, ','); continue; }\n`).join('')}            p = strchr(p + 1, ',');
            n = (uint32_t)strtoul(p + 1, NULL, 10);
            arrkind[narr] = kind;
${refs.lists ? `            if (kind == 'n') {
                es_list *l = es_list_alloc(n);
                for (k = 0; k < n; k++) { p = strchr(p + 1, ','); es_list_data(l)[k] = p[1] == 'h' ? es_hole() : d(p + 1); }
                arr[narr++] = l;
            }
` : ''}${refs.objectLists ? `            if (kind == 'o') {
                es_olist *l = es_olist_alloc(n);
                for (k = 0; k < n; k++) {
                    p = strchr(p + 1, ',');
                    if (p[1] == 'u') es_olist_put(l, k, (es_obj *)es_undefined());
                    else if (p[1] != 'h') es_olist_put(l, k, (es_obj *)ob[atoi(p + 1)]);
                }
                arr[narr++] = l;
            }
` : ''}${refs.bufs ? `            if (kind >= '0' && kind <= '8') {
                es_buf *l = es_buf_make((uint32_t)(kind - '0'), n);
                for (k = 0; k < n; k++) { p = strchr(p + 1, ','); es_buf_put(kind - '0', l->data, k, d(p + 1)); }
                arr[narr++] = l;
            }
` : ''}${refs.anyLists ? `            if (kind == 'a') {
                es_alist *l = es_alist_alloc(n);
                for (k = 0; k < n; k++) { p = strchr(p + 1, ','); if (p[1] != 'h') { pend_any[npendany] = &es_alist_data(l)[k]; pend_text[npendany++] = p + 2; } }
                arr[narr++] = l;
            }
` : ''}${refs.stringLists ? `            if (kind == 's') {
                es_slist *l = es_slist_alloc(n);
                for (k = 0; k < n; k++) {
                    p = strchr(p + 1, ',');
                    if (p[1] != 'h') { es_str *e = units_of(p + 1); es_slist_put(l, k, e); es_str_drop(e); }
                }
                arr[narr++] = l;
            }
` : ''}            (void)k;
            p = strchr(p + 1, ',');
        }
        for (i = 0; i < npend; i++) {
            void *o = ob[pend_ob[i]];
            if (pend_kind[i] != 'l') es_obj_put_obj(o, (uint32_t)pend_field[i], pend_to[i] < 0 ? niltok(pend_to[i] == -1 ? 'u' : 'n') : ob[pend_to[i]]);
${refs.bufs ? `            else if (arrkind[pend_to[i]] >= '0' && arrkind[pend_to[i]] <= '8') es_obj_put_buf(o, (uint32_t)pend_field[i], (es_buf *)arr[pend_to[i]]);
` : ''}${refs.lists ? `${''}            else if (arrkind[pend_to[i]] == 'n') es_obj_put_list(o, (uint32_t)pend_field[i], (es_list *)arr[pend_to[i]]);
` : ''}${refs.objectLists ? `            else if (arrkind[pend_to[i]] == 'o') es_obj_put_olist(o, (uint32_t)pend_field[i], (es_olist *)arr[pend_to[i]]);
` : ''}${refs.anyLists ? `            else if (arrkind[pend_to[i]] == 'a') es_obj_put_alist(o, (uint32_t)pend_field[i], (es_alist *)arr[pend_to[i]]);
` : ''}${refs.stringLists ? `            else if (arrkind[pend_to[i]] == 's') es_obj_put_slist(o, (uint32_t)pend_field[i], (es_slist *)arr[pend_to[i]]);
` : ''}        }
${tableKinds().map((K, i) => `        for (i = 0; i < npend; i++) if (pend_kind[i] == 'l' && arrkind[pend_to[i]] == '${String.fromCharCode(65 + i)}') ${nameOf(K)}_give(ob[pend_ob[i]], (uint32_t)pend_field[i], (${nameOf(K)} *)arr[pend_to[i]]);
        for (i = 0; i < narr; i++) if (arrkind[i] == '${String.fromCharCode(65 + i)}') filltab_${i}(i);\n`).join('')}${refs.mixes ? '        for (i = 0; i < npendany; i++) *pend_any[i] = mkany(pend_text[i]);\n' : ''}    }
    ${refs.mixes ? `/* "N3ff0...", "B1", "U", "L", "Tt41.42", "O3" the table's object, "A2" the arrays table's: one more count of what it holds. */
    static es_any mkany(char *q) {
        switch (*q) {
            case 'N': return es_any_num(d(q + 1));
            case 'B': return es_any_bool(q[1] == '1');
            case 'L': return ES_ANY_NULL;
            case 'T': return es_any_str(units_of(q + 1));
            case 'O': return es_any_retain(es_any_ref(ES_ANY_T_OBJ, ob[atoi(q + 1)]));
            case 'A': { char k = arrkind[atoi(q + 1)]; return es_any_retain(es_any_ref(k == 'n' ? ES_ANY_T_LIST : k == 'o' ? ES_ANY_T_OLIST : k == 's' ? ES_ANY_T_SLIST : k == 'a' ? ES_ANY_T_ALIST : k >= 'A' && k <= 'Z' ? ES_ANY_T_COLL : ES_ANY_T_BUF, arr[atoi(q + 1)])); }
            default: return ES_ANY_UNDEF;
        }
    }` : ''}
    static __attribute__((unused)) void droptables(void) {
        int j;
        for (j = 0; j < narr; j++) {
${tableKinds().map((K, i) => `            if (arrkind[j] == '${String.fromCharCode(65 + i)}') ${nameOf(K)}_drop((${nameOf(K)} *)arr[j]);\n`).join('')}${refs.bufs ? `            if (arrkind[j] >= '0' && arrkind[j] <= '8') es_buf_drop((es_buf *)arr[j]);
` : ''}${refs.lists ? `            if (arrkind[j] == 'n') es_list_drop((es_list *)arr[j]);
` : ''}${refs.objectLists ? `            if (arrkind[j] == 'o') es_olist_drop((es_olist *)arr[j]);
` : ''}${refs.anyLists ? `            if (arrkind[j] == 'a') es_alist_drop((es_alist *)arr[j]);
` : ''}${refs.stringLists ? `            if (arrkind[j] == 's') es_slist_drop((es_slist *)arr[j]);
` : ''}        }
        for (j = 0; j < nob; j++) es_obj_drop(ob[j]);
    }
    /* "p,k" the table's object k, "p,u" undefined. */
    static __attribute__((unused)) void *objarg(char *s) { return niltok(s[2]) ? niltok(s[2]) : ob[atoi(s + 2)]; }
${refs.objectLists ? `    /* "L,n,e0,h,u,..." as an array of the table's objects: h a hole, u undefined. */
    static __attribute__((unused)) es_olist *mkolist(char *s) {
        if (niltok(*s)) return (es_olist *)niltok(*s);
        uint32_t n = (uint32_t)strtoul(s + 2, NULL, 10), k = 0;
        es_olist *r = es_olist_alloc(n);
        char *p = strchr(s + 2, ',');
        while (p && k < n) {
            if (p[1] == 'u') es_olist_put(r, k, (es_obj *)es_undefined());
            else if (p[1] != 'h') es_olist_put(r, k, (es_obj *)ob[atoi(p + 1)]);
            k++;
            p = strchr(p + 1, ',');
        }
        return r;
    }
` : ''}${shownShapes.map((def) => `    static __attribute__((unused)) void show_${def.name}(es_s_${def.name} *o);
${refs.objectLists ? `    static __attribute__((unused)) void showl_${def.name}(es_olist *l);
` : ''}`).join('')}${[...tables.values()].map((t) => `    static __attribute__((unused)) void ${tableName(t)}(${collC(t)} *l);
`).join('')}${[...alists.values()].map((t) => `    static __attribute__((unused)) void ${alistName(t)}(es_alist *l);
`).join('')}${[...mixes.values()].map((t) => `    static __attribute__((unused)) void ${mixName(t)}(es_any v);
`).join('')}${[...alists.values()].map((t) => `    static void ${alistName(t)}(es_alist *l) {
        uint32_t j;
        int k;
        if (shownil(l)) return;
        k = seen_in(lseen, &nlseen, l);
        if (k >= 0) { printf("@%d", k); return; }
        printf("@%d[", -1 - k);
        for (j = 0; j < l->len; j++) { if (j) printf(","); if (l->data[j] == ES_ANY_HOLE) printf("h"); else ${showBoxed(t.elem, 'l->data[j]')} }
        for (j = 0; j < l->nprops; j++) { printf(j ? "," : "|"); hex(l->props[j].key); printf(":"); ${showBoxed(t.elem, 'l->props[j].value')} }
        printf("]");
    }
`).join('')}${[...tables.values()].map((t) => {
        const T = collC(t);
        const place = t.k === 'set' || !t.table ? '-1.0 + 0.0 * !' : t.key.k === 'f64' ? 'es_key_num_place' : 'es_key_str_place';
        const key = (v: string): string => (collKind(t)[0] === 'm' ? showBoxed(t.key, v) : showOf(t.key, v));
        const val = (v: string): string => (t.k === 'set' ? '' : collKind(t)[1] === 'm' ? showBoxed(t.value, v) : showOf(t.value, v));
        return `    /* Its entries as an object lists its keys: the array indices by size, then the rest. */
    static void ${tableName(t)}(${T} *l) {
        uint32_t i;
        double last = -1.0;
        int k, first = 1;
        if (shownil(l)) return;
        k = seen_in(lseen, &nlseen, l);
        if (k >= 0) { printf("@%d", k); return; }
        printf("@%d{", -1 - k);
        for (;;) {
            uint32_t at = l->n;
            for (i = 0; i < l->n; i++) if (l->alive[i]) { double x = ${place}(l->keys[i]); if (x > last && (at == l->n || x < ${place}(l->keys[at]))) at = i; }
            if (at == l->n) break;
            last = ${place}(l->keys[at]);
            if (!first) printf(",");
            first = 0; ${key('l->keys[at]')} printf("="); ${val('l->vals[at]')}
        }
        for (i = 0; i < l->n; i++) {
            if (!l->alive[i] || ${place}(l->keys[i]) >= 0.0) continue;
            if (!first) printf(",");
            first = 0; ${key('l->keys[i]')} printf("="); ${val('l->vals[i]')}
        }
        printf("}");
    }
`;
    }).join('')}${[...mixes.values()].map((t) => `    static __attribute__((unused)) void ${mixName(t)}(es_any v) {
        switch (ES_ANY_TAG(v)) {
            case ES_ANY_T_UNDEF: printf("U"); return;
            case ES_ANY_T_NULL: printf("L"); return;
            case ES_ANY_T_BOOL: printf("%d", (int)(v & 1u)); return;
${t.of.map((x) => (x.k === 'string' ? '            case ES_ANY_T_STR: showstr((es_str *)ES_ANY_PTR(v)); return;'
        : x.k === 'obj' ? `            case ES_ANY_T_OBJ: show_${x.name}((es_s_${x.name} *)ES_ANY_PTR(v)); return;`
            : x.k === 'buf' ? `            case ES_ANY_T_BUF: showbuf(${KINDS.indexOf(x.elem)}, (es_buf *)ES_ANY_PTR(v)); return;`
                : x.k === 'list' ? (!nativeElem(x.elem) ? `            case ES_ANY_T_ALIST: ${alistName(x)}((es_alist *)ES_ANY_PTR(v)); return;` : x.elem.k === 'obj' ? `            case ES_ANY_T_OLIST: showl_${x.elem.name}((es_olist *)ES_ANY_PTR(v)); return;`
                    : x.elem.k === 'string' ? '            case ES_ANY_T_SLIST: showslist((es_slist *)ES_ANY_PTR(v)); return;' : '            case ES_ANY_T_LIST: showlist((es_list *)ES_ANY_PTR(v)); return;') : '')).filter((x) => x).join('\n')}
            default: hex(es_any_as_num(v));
        }
    }
`).join('')}${shownShapes.map((def) => `    static void show_${def.name}(es_s_${def.name} *o) {
        int k;
        if (shownil(o)) return;
        if (((es_obj *)o)->rc == 0xDEADDEADu) { printf("dead"); return; }
        k = seen_in(seen, &nseen, o);
        if (k >= 0) { printf("#%d", k); return; }
        printf("#%d{", -1 - k);
        ${def.fields.filter(([n]) => n !== KIND).map(([n, ft], j) => `${j ? 'printf(","); ' : ''}${ft.k === 'map' || ft.k === 'set' ? `${tableName(ft)}(o->${cField(n)});` : ft.k === 'mix' ? `${mixName(ft)}(o->${cField(n)});` : ft.k === 'obj' ? `show_${ft.name}(o->${cField(n)});`
            : ft.k === 'string' ? `showstr(o->${cField(n)});`
            : ft.k === 'buf' ? `showbuf(${KINDS.indexOf(ft.elem)}, o->${cField(n)});`
            : ft.k === 'list' ? (!nativeElem(ft.elem) ? `${alistName(ft)}(o->${cField(n)});` : ft.elem.k === 'obj' ? `showl_${(ft.elem as { name: string }).name}(o->${cField(n)});` : ft.elem.k === 'string' ? `showslist(o->${cField(n)});` : `showlist(o->${cField(n)});`)
                : ft.k === 'bool' && (ft.nil || def.family) ? `showflag(o->${cField(n)});` : `hex((double)o->${cField(n)});`}`).join(' ')}
        printf("}");
    }
${refs.objectLists ? `    static void showl_${def.name}(es_olist *l) {
        uint32_t j;
        int k;
        if (shownil(l)) return;
        k = seen_in(lseen, &nlseen, l);
        if (k >= 0) { printf("@%d", k); return; }
        printf("@%d[", -1 - k);
        for (j = 0; j < es_olist_size(l); j++) { if (j) printf(","); if (!es_olist_data(l)[j]) printf("h"); else show_${def.name}((es_s_${def.name} *)es_olist_data(l)[j]); }
        for (j = 0; j < es_olist_props(l); j++) { printf(j ? "," : "|"); hex(es_olist_prop_key(l, j)); printf(":"); show_${def.name}((es_s_${def.name} *)es_olist_prop_value(l, j)); }
        printf("]");
    }
` : ''}`).join('')}` : ''}
    ${strings || refs.lists || refs.bufs || objects ? 'extern long es_ref_live;' : ''}
    /* "n,e0,e1,..." into vals, and a buffer for n elements of the given size. */
    static inline void *vec(char *s, size_t size, uint32_t *n) {
        uint32_t k = 0;
        char *p = strchr(s, ',');
        *n = (uint32_t)strtoul(s, NULL, 10);
        while (p && k < 64u) { vals[k++] = d(p + 1); p = strchr(p + 1, ','); }
        return calloc(*n > 0 ? *n : 1, size);
    }

${refs.errors ? `    /* What the program threw: an Error as its name and message, a string after a quote, a number as JS writes it. */
    static __attribute__((unused)) void showthrown(void) {
        double at;
        es_any v;
        es_str *s;
        uint32_t j;
        es_thrown_take(&at);
        v = es_any_in(&at);
        /* Of JS's own classes, as a fault of the language's own is shown. */
        if (ES_ANY_TAG(v) == ES_ANY_T_OBJ && (es_str_data(((es_str **)(void *)((unsigned char *)ES_ANY_PTR(v) + 16))[0])[0] == 'T' || es_str_data(((es_str **)(void *)((unsigned char *)ES_ANY_PTR(v) + 16))[0])[0] == 'R')) { printf("throw"); es_any_drop(&at); return; }
        printf("throw:s:");
        if (ES_ANY_TAG(v) == ES_ANY_T_OBJ) {
            es_str **f = (es_str **)(void *)((unsigned char *)ES_ANY_PTR(v) + 16);
            for (j = 0; j < es_str_length(f[1]); j++) printf("%04x", (unsigned)es_str_data(f[1])[j]);
            printf("003a0020");
            for (j = 0; j < es_str_length(f[2]); j++) printf("%04x", (unsigned)es_str_data(f[2])[j]);
        } else {
            if (ES_ANY_TAG(v) == ES_ANY_T_STR) printf("0027");
            s = es_any_text(v);
            for (j = 0; j < es_str_length(s); j++) printf("%04x", (unsigned)es_str_data(s)[j]);
            es_str_drop(s);
        }
        es_any_drop(&at);
    }
` : ''}    int main(void) {
        static char line[1 << 16];
        while (fgets(line, sizeof line, stdin)) {
            char *tok[32];
            int n = 0;
            char *p = strtok(line, " \\n");
            while (p && n < 32) { tok[n++] = p; p = strtok(NULL, " \\n"); }
            if (n == 0) continue;
            switch (atoi(tok[0])) {
    ${cases.join('\n')}
            default: return 7;
            }
        }
        ${refs.state ? 'es_module_end();' : ''}
        ${refs.cycles ? 'es_module_collect();' : ''}
        ${strings || refs.lists || refs.bufs || objects ? 'printf("live %ld\\n", es_ref_live);' : ''}
        return 0;
    }
    `;
    }

    /** `v`, of type `t` as JS has it, as the interpreter holds it: an object of a family says which type it is of. */
    function seat(v: unknown, t: EirType, seen = new Set<unknown>()): void {
        if (typeof v !== 'object' || v === null || seen.has(v)) return;
        const at = t.k === 'mix' ? typeIn(v, t) : t;
        if (at.k !== 'obj' && at.k !== 'list') return;
        seen.add(v);
        if (at.k === 'list') { for (const x of v as unknown[]) seat(x, at.elem, seen); return; }
        const def = lowered.structs.get(at.name)!, o = v as FnObject;
        for (const [n, ft] of def.fields) seat(fieldIn(o, def, n), ownType(o, def, n) ?? ft, seen);
        if (!def.family?.some((m) => m.slots) || KIND in o) return;
        const held = def.fields.map(([n]) => [n, fieldIn(o, def, n)] as const), kind = kindOf(o, def);
        for (const n of Object.keys(o)) delete o[n];
        for (const [n, x] of held) if (x !== undefined) (o as Record<string, unknown>)[n] = x;
        o[KIND] = kind;
    }
    return { tuples, decode, encode, harness, seat };
}

/**
 * `names`' functions from `lowered`, each called `calls` times with inputs drawn
 * from `seed`, against `native` — the same functions as JavaScript.
 */
export function differential(
    lowered: ModuleLowering,
    native: Native,
    names: readonly string[],
    options: { calls?: number; seed?: number; inputs?: readonly (readonly FnArg[])[]; interleave?: boolean } = {},
): DifferentialResult {
    const { decode, encode, harness, seat, tuples: drawn } = codec(lowered, options);
    // Given inputs, every function takes those; else each draws its own.
    const tuples = (types: readonly EirType[]): Iterable<FnArg[]> => (options.inputs ? options.inputs.map((a) => [...a]) : drawn(types));
    const fns = names.map((n) => lowered.fns.get(n)!);
    const c = emitModuleC(lowered.fns, names, lowered.structs);
    const dir = mkdtempSync(join(tmpdir(), 'estella-differential-'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'estella_lang.h'), c.header);
    writeFileSync(join(dir, 'module.h'), c.decls);
    writeFileSync(join(dir, 'module.c'), c.source);
    const refs: Refs = {
        strings: c.decls.includes('es_str_make'), lists: c.decls.includes('es_list_alloc'),
        objects: c.decls.includes('es_obj_new'), objectLists: c.decls.includes('es_olist_alloc'), stringLists: c.decls.includes('es_slist_alloc'), nilStrings: c.decls.includes('es_take_thrown'), state: c.decls.includes('es_module_end'), bufs: c.decls.includes('es_buf_make'), cycles: c.decls.includes('es_module_collect'), mixes: c.header.includes('typedef uint64_t es_any;'), anyLists: c.decls.includes('es_alist_alloc'), errors: c.decls.includes('es_thrown_take'),
    };
    const counted = refs.bufs || refs.strings || refs.lists || refs.objects;
    writeFileSync(join(dir, 'main.c'), harness(fns, refs));
    const exe = join(dir, `module${process.platform === 'win32' ? '.exe' : ''}`);
    // Parallel loops on, from their first pass: the differential sees them run on threads.
    const parallel = openmpFlags(findHostCC()!).length > 0
        ? [...openmpFlags(findHostCC()!), '-DES_PARALLEL_MIN=0', '-DES_PARALLEL_MIN_NESTED=0'] : [];
    const built = spawnSync(findHostCC()!, [...CFLAGS, ...compilerFlags(findHostCC()!), ...parallel, ...(counted ? ['-DES_REF_COUNT'] : []), '-Wall', '-Wextra', '-o', exe,
        join(dir, 'main.c'), join(dir, 'module.c'), '-lm'], { encoding: 'utf8' });
    // A warning in generated code is one nobody will read: the bar is none.
    const build = built.status !== 0 || built.stderr.trim() !== '' ? `${built.stderr}`.trim() || 'failed' : null;

    const lines: string[] = [];
    const expected: string[] = [];
    const interpreted: string[] = [];
    // One call of each function in turn, rather than all of one's: what one leaves in a module's variables, others see.
    const draws = fns.map((f) => [...tuples(f.params.map((p) => p.type))]);
    const turns: [EirFn, number, FnArg[]][] = [];
    if (options.interleave) for (let i = 0; i < Math.max(0, ...draws.map((d) => d.length)); i++) fns.forEach((f, k) => { if (draws[k]![i]) turns.push([f, k, draws[k]![i]!]); });
    else fns.forEach((f, k) => { for (const a of draws[k]!) turns.push([f, k, a]); });
    {
        for (const [f, k, args] of turns) {
            const call = `${f.name}(${encode(args, f)})`;
            const js = copyArgs(args);
            // The layer's one stated difference: returning a read from outside an
            // array returns NaN, where JS returns undefined.
            const answer = answerOf(() => native[f.name]!(...js));
            const want = decode(answer === undefined && f.ret.k === 'f64' && !f.ret.nil ? NaN : answer, js, f);
            const mine = copyArgs(args);
            f.params.forEach((p, i) => { seat(mine[i], p.type); });
            const ir = forEir(mine);
            const got = decode(answerOf(() => callFn(lowered.fns, f.name, ir)), ir, f);
            if (got !== want) interpreted.push(`${call} = ${want}, interpreter gave ${got}`);
            lines.push(`${k} ${encode(args, f)}`);
            expected.push(`${call} = ${want}`);
        }
    }
    if (build) return { build, interpreted, compiled: [], run: null, calls: expected.length };
    // Three threads show a parallel loop's as well as every core does, and leave the machine the others.
    const run = spawnSync(exe, [], {
        env: { ...process.env, OMP_NUM_THREADS: '3', OMP_WAIT_POLICY: 'passive' },
        input: `${lines.join('\n')}\n`, encoding: 'utf8', maxBuffer: 1 << 26, timeout: Number(process.env.ESTELLA_RUN_MS ?? 60_000) });
    if (run.status !== 0) {
        // The calls kept beside the program, to run it again by hand.
        writeFileSync(join(dir, 'input.txt'), `${lines.join('\n')}\n`);
        const why = run.error ? `the C did not finish: ${run.error.message}` : `status ${run.status}: ${run.stderr}`;
        return { build, interpreted, compiled: [], run: `${why} (input: ${join(dir, 'input.txt')}, ${run.stdout.split('\n').length - 1} lines answered)`, calls: expected.length };
    }
    const got = run.stdout.trim().split(/\r?\n/);
    // Every string and array the calls made, and every one they were handed, let go by the end.
    if (counted) {
        const live = got.pop();
        if (live !== 'live 0') return { build, interpreted, compiled: [`strings, arrays or objects still alive after every call: ${live}`], run: null, calls: expected.length };
    }
    const compiled = expected.flatMap((e, i) => (e.endsWith(` = ${got[i]}`) ? [] : [`${e}, C gave ${got[i]}`]));
    return { build, interpreted, compiled, run: null, calls: expected.length };
}
