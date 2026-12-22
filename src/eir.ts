// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    eir.ts
 * @brief   Estella IR, high level — typed, and ECS-aware.
 *
 * @details The reason this layer exists rather than lowering the TS AST straight
 *          to LLVM: by LLVM IR a query is an opaque call, and the optimisations
 *          that pay — copy-in/copy-out elimination, archetype specialisation,
 *          query fusion, change-detection sinking — need to see that a system
 *          walks rows of components. Once that is gone it cannot be recovered.
 *
 *          So `RowLoop` is a first-class statement here and `CompField` a
 *          first-class place, instead of both being calls.
 *
 *          Statement tree, not a CFG. The doc puts SSA and explicit memory at
 *          EIR-low; making this one a CFG too would buy nothing a Stage 1
 *          interpreter can use, and the split is where RC insertion and
 *          bounds-check elimination will live.
 */
import type { HostCall, HostOp } from './host';

/** Every value in EIR carries one of these; there is no `any` to fall back to. */
export type EirType = (
    | { readonly k: 'f64' }
    | { readonly k: 'bool' }
    /**
     * A string, as the engine's id for it (`EngineStrings.id`). Only ever
     * compared with a literal or replaced by one; see engine.ts for why.
     */
    | { readonly k: 'str' }
    | { readonly k: 'entity' }
    /** A component row — its fields come from the component's declared shape. */
    | { readonly k: 'comp'; readonly name: string }
    /** A resource, addressed by field like a component. */
    /** `mut` is `ResMut`: the host has to write the block back after the call. */
    | { readonly k: 'res'; readonly name: string; readonly mut: boolean }
    /** `without`: components a row must NOT have, as `Query(...).without(X)` says. Absent is none. */
    | { readonly k: 'query'; readonly args: readonly QueryArg[]; readonly without?: readonly string[] }
    /**
     * A resource the system only CALLS (`tween.to(...)`): it is never read as
     * memory, so it has no slot in the ctx; the calls reach it as deferred
     * call records (see `CallSite`).
     */
    | { readonly k: 'service'; readonly name: string }
    /** A deferred-mutation channel: Commands, and later an EventWriter. */
    /** Something a system APPENDS to: the command queue, or one event's writer. */
    | { readonly k: 'channel'; readonly name: string; readonly channel: 'commands' | 'event' }
    /** `EventReader(E)`: this frame's payloads of one event, walked like rows. */
    | { readonly k: 'events'; readonly name: string }
    /** A typed array the caller owns, passed by reference: its memory and length. */
    | { readonly k: 'array'; readonly elem: ArrayElem }
    /**
     * An object of a fixed shape, held by reference as JS holds it: a local or
     * a parameter is the object, not a copy. `name` is the shape's, one per
     * distinct set of fields (`StructDef`), so two interfaces with the same
     * fields are one type, as TypeScript's structural typing has it.
     */
    | { readonly k: 'struct'; readonly name: string }
    /** What a function that returns nothing returns; never a value's type. */
    | { readonly k: 'void' }
    /**
     * A JS string in a module function: UTF-16 code units, immutable, counted
     * by reference in C. Not `str`, which is an engine's id for a string a
     * system stores in a component.
     */
    | { readonly k: 'string' }
    /**
     * A JS array (`number[]`) in a module function: grows and shrinks, held by
     * reference as JS holds it (two names for one array see each other's
     * writes), counted by reference in C. Holes and keys that are not indices
     * (`a[-1]`, `a[1.5]`) are kept as JS keeps them. Not `array`, a typed
     * array of fixed length.
     */
    | { readonly k: 'list'; readonly elem: EirType }
    /**
     * A JS `Set`, held by reference and counted as an array is. `key` is a number or a string; keys are equal by
     * SameValueZero and kept in the order first added (collection.h).
     */
    /** `weak`: a WeakSet, whose keys are held by what else holds them alone. */
    | { readonly k: 'set'; readonly key: EirType; readonly weak?: true }
    /**
     * A typed array held by reference: made here, kept in a field or a variable, or returned. Counted; its length
     * never changes. One a function is only handed to read and write is an `array`, and a `const` bound to one of
     * these is read and written through a `view` of it, which is an `array` too.
     */
    | { readonly k: 'buf'; readonly elem: ArrayElem }
    /**
     * A value of one of several types (`string | number`), which says which it is: `of` at least two, each held another
     * way. Undefined and null are said by `nil`, as of any type.
     */
    | { readonly k: 'mix'; readonly of: readonly EirType[]; readonly open?: true }
    /**
     * A JS `Map` of number or string keys to any value held here but a Set or a Map; or, a `table`, a plain object of
     * whatever keys it is given (`Record<string, number>`), whose own keys it lists as an object does (`copy`).
     */
    | { readonly k: 'map'; readonly key: EirType; readonly value: EirType; readonly table?: true; readonly weak?: true }
    /**
     * An object a module function holds by reference, as JS holds every
     * object: two names, or a name and an array's element, are one object, and
     * a write through either is seen through both. A shape is one of these,
     * rather than a `struct`, when the module keeps it in an array: there it
     * outlives the statement that made it and is shared. Counted by reference
     * in C. A read of an element that is not there is `undefined`, and a field
     * of that throws a TypeError, as in JS. Its fields are numbers and
     * booleans.
     */
    | { readonly k: 'obj'; readonly name: string }
) & {
    /**
     * Whether a value of the type may be nothing: 1 undefined, 2 null, 3 either; absent, neither. A property of the
     * type and not a kind of its own, as `number | undefined` is still held where a number is. Only a value typed so
     * holds one: `as` makes it a plain one, which for a number is ToNumber (undefined NaN, null 0).
     */
    readonly nil?: Nil;
};

export type Nil = 1 | 2 | 3;

/** A value of any type (`unknown`, `object`): a number, a boolean, a string, or anything held by reference. */
export const OPEN: EirType & { k: 'mix' } = { k: 'mix', of: [{ k: 'f64' }, { k: 'bool' }, { k: 'string' }], open: true };
/** Whether a value of `t`, never nothing, may be one of `mix`. */
export const holds = (mix: EirType & { k: 'mix' }, t: EirType): boolean => mix.of.some((x) => sameType(x, t)) || (mix.open === true && isRef(t) && t.k !== 'mix' && !t.nil);

/** `t` with `nil` as given (0 for a plain one), whatever it had. */
export function withNil(t: EirType, nil: number): EirType {
    if ((t.nil ?? 0) === nil) return t;
    const { nil: _was, ...plain } = t;
    return (nil === 0 ? plain : { ...plain, nil: nil as Nil }) as EirType;
}

/**
 * The shape that holds a module's variables (`state`), one field each, and what the function giving a field its
 * first value is named before the field: they run once, in the order the module's functions have them, before
 * anything of the module's that reads one.
 */
export const STATE = 'ModuleState';
export const START = '%start ';

/** Whether `body` reads or writes a variable of the module itself, its callees aside. */
export function usesState(body: unknown): boolean {
    return JSON.stringify(body).includes('"e":"state"');
}

/** Whether anything in `held` is of one of any type: what a module then holds says which of its shapes each object is. */
export const holdsOpen = (held: unknown): boolean => JSON.stringify(held, (_k, v: unknown) => (v instanceof Map ? [...v.values()] : v)).includes('"open":true');

/** How a value of type `t` says what it is among others: a kind of its own, or null for one that has none. */
export type MixKind = 'num' | 'bool' | 'str' | 'list' | 'olist' | 'slist' | 'alist' | 'obj' | 'buf'
    /** Asked of one of any type only: a function, a tuple, anything held by reference that is no string. */
    | 'fn' | 'tuple' | 'ref';
export function mixKind(t: EirType): MixKind | null {
    switch (t.k) {
        case 'f64': return 'num';
        case 'bool': return 'bool';
        case 'string': return 'str';
        case 'list': return t.elem.k === 'obj' ? 'olist' : t.elem.k === 'string' ? 'slist' : t.elem.k === 'f64' && !t.elem.nil ? 'list' : 'alist';
        case 'obj': return 'obj';
        case 'buf': return 'buf';
        default: return null;
    }
}
const MIX_ORDER: readonly MixKind[] = ['num', 'bool', 'str', 'list', 'olist', 'slist', 'alist', 'obj', 'buf'];

/** One type for a value of any of `types`, or null where two of them could not be told apart. */
export function mixOf(types: readonly EirType[]): EirType | null {
    let nil = 0;
    if (types.some((t) => t.k === 'mix' && t.open)) return types.every((t) => t.k === 'mix' || holds(OPEN, withNil(t, 0))) ? withNil(OPEN, types.reduce((n, t) => n | (t.nil ?? 0), 0)) : null;
    const kinds = new Map<MixKind, EirType>();
    for (const x of types.flatMap((t) => (t.k === 'mix' ? t.of.map((u) => withNil(u, t.nil ?? 0)) : [t]))) {
        nil |= x.nil ?? 0;
        const t = withNil(x, 0);
        const kind = mixKind(t);
        if (!kind) return null;
        const was = kinds.get(kind);
        if (was && !sameType(was, t)) return null;
        kinds.set(kind, t);
    }
    const of = MIX_ORDER.flatMap((k) => (kinds.has(k) ? [kinds.get(k)!] : []));
    return of.length === 0 ? null : withNil(of.length === 1 ? of[0]! : { k: 'mix', of }, nil);
}

/** What `throw` throws and `catch` is given, `error` the module's shape of an Error: a value of any type that is no other object. */
export const thrownType = (error: string): EirType => ({ k: 'mix', of: [{ k: 'f64' }, { k: 'bool' }, { k: 'string' }, { k: 'obj', name: error }], nil: 3 });
/** The field of an Error's shape that says of which class it was made: what `instanceof` asks. */
export const ERROR_CLASS = '%class';

/** The field of a family's shape that says which of its types an object is. */
export const KIND = '%kind';

export interface FamilyMember {
    readonly fields: readonly string[];
    readonly optional: readonly string[];
    /** The fields whose type is one value: what tells the types apart. */
    readonly tags: Readonly<Record<string, string | number | boolean>>;
    /** What it holds in a field the family's shape holds one of several types in, where that is fewer. */
    readonly types?: Readonly<Record<string, EirType>>;
    /** Where the shape keeps a field of it that another of the types has as something else: under another name than its own. */
    readonly slots?: Readonly<Record<string, string>>;
}

/** The field of a family's shape that `m` keeps its field `name` in. */
export const slotOf = (m: FamilyMember, name: string): string => (m.slots && Object.hasOwn(m.slots, name) ? m.slots[name]! : name);
/** The field of `m` its family's shape keeps in `slot`, or null where `m` has none there. */
export const keptIn = (m: FamilyMember, slot: string): string | null => m.fields.find((n) => slotOf(m, n) === slot) ?? null;

/** What a call of a function held as a value goes through, before the name of its shape. */
export const CALL = '%call ';

/** One function value's object: its shape, its id among those of its type, and the function it runs, which takes it first. */
export interface FnEnv {
    readonly shape: string;
    readonly id: number;
    readonly runs: string;
    /** Never called through its type: only by name, where it is made. */
    readonly direct: boolean;
}

/** A fixed object shape: its fields, each a number, a boolean or another shape. */
export interface StructDef {
    readonly name: string;
    readonly fields: readonly (readonly [string, EirType])[];
    /** Held by reference (`obj`), because the module keeps the shape in arrays. */
    readonly boxed?: boolean;
    /**
     * A function held as a value: one of `envs`, objects of an `id` and what the function took from around it, told
     * apart by the id. A call of one is a call of CALL + the shape's name, which calls the function the id says.
     */
    readonly fn?: { readonly params: readonly EirType[]; readonly ret: EirType; readonly envs: readonly FnEnv[] };
    /**
     * Of classes that extend one another: all one shape with every field any has, `KIND` the number of the class one is
     * of. The fields every one of them has.
     */
    readonly common?: readonly string[];
    /** The classes of the module that extend JS's Error, by number from 1: the name each is exported by, or null. */
    readonly errors?: readonly (string | null)[];
    /** What stands for an object JS holds: its number (host.ts). */
    readonly host?: true;
    /** JS's Error, of whichever of its classes `%class` says: only a throw hands one to JS. */
    readonly error?: boolean;
    /** Made for the module's own ends, and no type of the program's: a function's environment, a shared local. */
    readonly own?: boolean;
    /**
     * Of several object types some union names (`Circle | Box`): all one shape, with every field any has, so an object
     * is of a type and of its union without being changed, and `x.kind` is one read. `KIND`, the first field, is which
     * of these it was made as: the fields it has, and what TypeScript says some of them are.
     */
    readonly family?: readonly FamilyMember[];
    /** Of a tuple: an array to JS, its fields its elements, `0`, `1`, ... */
    readonly tuple?: boolean;
    /** Of a class: only its constructor makes one, and one handed to JS would lack its methods. */
    readonly cls?: boolean;
    /** The fields declared `f?`: undefined in one is the field not there, to what hands an object on to JS (build.ts). */
    readonly optional?: readonly string[];
}

/** A typed array's element type, one per JS typed array constructor of numbers. */
export type ArrayElem = 'f64' | 'f32' | 'i32' | 'u32' | 'i16' | 'u16' | 'i8' | 'u8' | 'u8c';

/** The constructor each element type is, by name. */
export const ARRAY_CTORS: Readonly<Record<string, ArrayElem>> = {
    Float64Array: 'f64', Float32Array: 'f32', Int32Array: 'i32', Uint32Array: 'u32', Int16Array: 'i16',
    Uint16Array: 'u16', Int8Array: 'i8', Uint8Array: 'u8', Uint8ClampedArray: 'u8c',
};

export const F64: EirType = { k: 'f64' };
export const BOOL: EirType = { k: 'bool' };
export const STR: EirType = { k: 'str' };
export const ENTITY: EirType = { k: 'entity' };
export const VOID: EirType = { k: 'void' };
export const STRING: EirType = { k: 'string' };
export const NUMBERS: EirType = { k: 'list', elem: { k: 'f64' } };

/** Whether two types are one: the same kind, shape, element type. */
/**
 * A value held by reference and counted: a string, an array, an object, a Set, a Map. The one answer every pass asks,
 * so a kind added here is owned, let go of and kept off threads everywhere at once.
 */
export function isRef(t: EirType): boolean {
    return t.k === 'string' || t.k === 'list' || t.k === 'obj' || t.k === 'set' || t.k === 'map' || t.k === 'buf' || t.k === 'mix';
}

/** The shapes held by reference an object of which may come to hold itself, through whatever it holds. */
export function cyclicShapes(structs: ReadonlyMap<string, StructDef>): Set<string> {
    const next = new Map<string, Set<string>>();
    const shapesIn = (t: EirType, out: Set<string>): Set<string> => {
        if (t.k === 'obj') out.add(t.name);
        else if (isRef(t)) for (const h of heldBy(t, structs)) shapesIn(h, out);
        return out;
    };
    for (const d of structs.values()) {
        if (!d.boxed) continue;
        const to = new Set<string>();
        for (const h of heldBy({ k: 'obj', name: d.name }, structs)) shapesIn(h, to);
        // A function value is its environments, and one of those is held as one.
        for (const e of d.fn?.envs ?? []) to.add(e.shape);
        next.set(d.name, to);
    }
    const out = new Set<string>();
    for (const from of next.keys()) {
        const seen = new Set<string>();
        const work = [...next.get(from)!];
        while (work.length > 0) {
            const at = work.pop()!;
            if (at === from) { out.add(from); break; }
            if (seen.has(at)) continue;
            seen.add(at);
            work.push(...(next.get(at) ?? []));
        }
    }
    return out;
}

/** Whether an array, a Set or a Map may hold values of `t`. */
export const mayHold = (t: EirType): boolean => t.k === 'f64' || t.k === 'bool' || isRef(t);

/** Whether an array holds elements of `t` as they are; any other is boxed (runtime/any.h), in codegen alone. */
export const nativeElem = (t: EirType): boolean => (t.k === 'f64' && !t.nil) || t.k === 'obj' || t.k === 'string';

/**
 * Element `i` of array `xs`, which holds it unless it is a hole: undefined, which throws where the element's type
 * could not hold it.
 */
export function heldElem(xs: Expr, i: Expr): Expr {
    const { elem } = xs.type as { readonly elem: EirType };
    const get = (type: EirType): Expr => ({ e: 'lop', op: 'get', args: [xs, i], type });
    if (elem.k === 'obj' || elem.k === 'string' || (elem.nil ?? 0) & 1) return get(elem);
    const v = get(withNil(elem, (elem.nil ?? 0) | 1));
    // One that may be null says itself which nothing it is; one of several types does too.
    return elem.nil || elem.k === 'mix' ? { e: 'as', v, type: elem } : { e: 'needs', v, name: 'element', type: elem };
}

/** A Set's or a Map's kind, as its C is named (runtime.ts CollKey, CollVal): its key's letter, then a Map's value's; `m` is boxed. */
export function collKind(t: EirType): string {
    const key = (x: EirType): string => (x.nil ? 'm' : x.k === 'f64' ? 'n' : x.k === 'string' ? 's' : x.k === 'obj' ? 'o' : 'm');
    const value = (x: EirType): string => (x.k === 'list' && nativeElem(x.elem) ? (x.elem.k === 'obj' ? 'L' : x.elem.k === 'string' ? 'S' : 'l')
        : x.k === 'string' ? 's' : x.k === 'obj' ? 'o' : x.k === 'bool' ? 'b' : x.k === 'buf' ? 'B' : x.k === 'f64' ? 'n' : 'm');
    return t.k === 'set' || t.k === 'map' ? (t.weak ? 'w' : key(t.key)) + (t.k === 'map' ? value(t.value) : '') : '';
}

/** The types a counted value of type `t` holds directly, and so may let go of: elements, keys, values, fields. */
export function heldBy(t: EirType, structs: ReadonlyMap<string, StructDef>): readonly EirType[] {
    switch (t.k) {
        case 'list': return [t.elem];
        // One of any type may be any of the module's objects, and through them anything they hold.
        case 'mix': return t.open ? [...t.of, ...[...structs.values()].filter((d) => d.boxed && d.name !== STATE).map((d): EirType => ({ k: 'obj', name: d.name }))] : t.of;
        case 'set': return t.weak ? [] : [t.key];
        case 'map': return t.weak ? [t.value] : [t.key, t.value];
        case 'obj': {
            const def = structs.get(t.name);
            // A function's own fields are its environment's, whichever that is.
            return def?.fn ? def.fn.envs.flatMap((e) => (structs.get(e.shape)?.fields ?? []).map(([, f]) => f)) : (def?.fields ?? []).map(([, f]) => f);
        }
        default: return [];
    }
}

export function sameType(a: EirType, b: EirType): boolean {
    if (a.k !== b.k || (a.nil ?? 0) !== (b.nil ?? 0)) return false;
    if ((a.k === 'struct' || a.k === 'obj') && (b.k === 'struct' || b.k === 'obj')) return a.name === b.name;
    if ((a.k === 'array' && b.k === 'array') || (a.k === 'buf' && b.k === 'buf')) return a.elem === b.elem;
    if (a.k === 'list' && b.k === 'list') return sameType(a.elem, b.elem);
    if (a.k === 'mix' && b.k === 'mix') return a.open === b.open && a.of.length === b.of.length && a.of.every((t, i) => sameType(t, b.of[i]!));
    if (a.k === 'set' && b.k === 'set') return a.weak === b.weak && sameType(a.key, b.key);
    if (a.k === 'map' && b.k === 'map') return a.table === b.table && a.weak === b.weak && sameType(a.key, b.key) && sameType(a.value, b.value);
    return true;
}

/**
 * What a module function does with an object it holds by reference (`obj`).
 * A field read or written of `undefined` (an array's element that is not
 * there) throws a TypeError, as JS throws one.
 */
export type ObjOp =
    /** (obj) -> the field's value: `o.f` */
    | 'get'
    /** (obj, value) -> void: `o.f = v` */
    | 'set'
    /** (obj, obj) -> boolean: `a === b`, the same object, undefined only itself */
    | 'same';

/**
 * What a module function does with arrays, each as ECMAScript says. A read of
 * a hole or of a key the array lacks is undefined, which this layer reads as
 * NaN (as it reads a typed array outside its length); the range analysis
 * refuses the uses where the two part ways. An optional argument is present
 * or not by the count of `args`.
 */
export type ListOp =
    /** (...numbers) -> list: `[a, b, c]` */
    | 'make'
    /** (list, number) -> number: `a[k]`, undefined (NaN) for a hole or a key it lacks */
    | 'get'
    /** (list) -> number */
    | 'length'
    /** (list, number, number) -> void: `a[k] = v`, past the end leaving holes, a key not an index kept beside */
    | 'set'
    /** (list, number) -> void: `a.length = n`, holes when it grows */
    | 'setLength'
    /** (list, ...numbers) -> number: the new length */
    | 'push'
    /** (list) -> number: undefined (NaN) when empty */
    | 'pop'
    /** (list[, number[, number]]) -> list, holes kept */
    | 'slice'
    /** (list, number[, number]) -> number: strict equality, holes skipped */
    | 'indexOf'
    /** (list, number[, number]) -> boolean: SameValueZero, a hole as undefined */
    | 'includes'
    /** (list, number[, number[, number]]) -> list: the same array */
    | 'fill'
    /** (list, number) -> boolean: whether an index below the length holds an element, undefined or not, and no hole */
    | 'holds'
    /** (list, number) -> the element `holds` said is there */
    | 'at'
    /** (list, list) -> boolean: `a === b`, the same array */
    | 'same';

/** What a module function does with a typed array it holds, each as ECMAScript says. */
export type BufOp =
    /** (number) -> buf: `new T(n)`, zeros; RangeError where n is no length */
    | 'make'
    /** (buf or list) -> buf: `new T(xs)`, its elements converted */
    | 'copy'
    /** (buf, number) -> number or undefined */
    | 'get'
    /** (buf, number, number) -> void */
    | 'set'
    /** (buf) -> number */
    | 'length'
    /** (buf, buf or list, number) -> void: `b.set(xs, at)`; RangeError where they do not fit */
    | 'setAll'
    /** (buf, number[, number[, number]]) -> buf: itself */
    | 'fill'
    /** (buf[, number[, number]]) -> buf: `subarray`'s elements are the first one's own */
    | 'slice' | 'subarray'
    /** (buf, buf) -> boolean: one object */
    | 'same';

/** The ones that change the typed array they are given. */
export const BUF_WRITES: ReadonlySet<BufOp> = new Set<BufOp>(['set', 'setAll', 'fill']);
/** The ones that may throw a RangeError. */
export const BUF_THROWS: ReadonlySet<BufOp> = new Set<BufOp>(['make', 'setAll']);

/** Each element type's constructor. */
export const CTOR_OF: Readonly<Record<ArrayElem, string>> = {
    f64: 'Float64Array', f32: 'Float32Array', i32: 'Int32Array', u32: 'Uint32Array', i16: 'Int16Array',
    u16: 'Uint16Array', i8: 'Int8Array', u8: 'Uint8Array', u8c: 'Uint8ClampedArray',
};

/** What a module function does with a Set or a Map, each as ECMAScript says. None throws. */
export type CollOp =
    /** () -> set or map: `new Set()`, `new Map()`, of the type the expression has */
    | 'make'
    /** (coll, key) -> boolean */
    | 'has'
    /** (set, key) -> void: `s.add(k)`, a key it has kept where it was */
    | 'add'
    /** (map, key, value) -> void: `m.set(k, v)` */
    | 'set'
    /** (map, key) -> value or undefined, for a key it lacks */
    | 'get'
    /** (coll, key) -> boolean: whether there was one */
    | 'delete'
    /** (coll) -> void */
    | 'clear'
    /** (coll) -> number */
    | 'size'
    /** (coll) -> number: entries live or deleted, which a walk goes up to (as JS's iterator, reading it each step) */
    | 'slots'
    /** (coll, number) -> boolean: whether that entry is live */
    | 'liveAt'
    /** (coll, number) -> key */
    | 'keyAt'
    /** (map, number) -> value */
    | 'valueAt'
    /** (map) -> map: a new one of its entries, in the order an object lists its keys */
    | 'copy';

/** The collection operations that change the collection they are given. */
export const COLL_WRITES: ReadonlySet<CollOp> = new Set<CollOp>(['add', 'set', 'delete', 'clear']);

/**
 * What a module function does with strings, each as ECMAScript says, and each
 * total: none throws for any input. An optional argument is present or not by
 * the count of `args`, because `s.slice(1)` and `s.slice(1, undefined)` agree
 * but `s.slice(1, NaN)` does not.
 */
export type StrOp =
    /** (string, string) -> string: joined, as in a template */
    | 'concat'
    /**
     * (string, string) -> string: JS's `a + b` with a string on a side, each side already made a string.
     * JS joins only when a side IS a string at run time: a side that is undefined (an array's element)
     * against a number adds them as numbers, which the range analysis refuses (undefinedPlus).
     */
    | 'plus'
    /** (number) -> string: Number::toString */
    | 'fromNumber'
    /** (boolean) -> string */
    | 'fromBool'
    /** (string) -> string: String(s), undefined (an array's element that is not there) the string "undefined" */
    | 'show'
    /** (...numbers) -> string: String.fromCharCode, each code unit ToUint16 */
    | 'fromCharCode'
    /** (string) -> number */
    | 'length'
    /** (string, number) -> number: NaN outside the string */
    | 'charCodeAt'
    /** (string) -> number: Number(s) */
    | 'toNumber'
    /** (string) -> number, (string[, number]) -> number: the number it starts with */
    | 'parseFloat' | 'parseInt'
    /** (number, number) -> string: x.toFixed(digits), digits a whole number from 0 to 100 or NaN */
    | 'toFixed'
    /** (number, number) -> string: x.toString(radix), radix a whole number from 2 to 36 */
    | 'toRadix'
    /** (string, number) -> string: '' outside the string */
    | 'charAt'
    /** (string, number) -> string: `s[i]`, undefined where there is no such unit */
    | 'at'
    /** (string, number[, number]) -> string */
    | 'slice' | 'substring'
    /** (string) -> string */
    | 'toUpperCase' | 'toLowerCase'
    /** (string, string[, number]) -> number */
    | 'indexOf' | 'lastIndexOf'
    /** (string, string[, number]) -> boolean */
    | 'includes' | 'startsWith' | 'endsWith'
    /** (string, string) -> boolean, by code unit */
    | 'eq' | 'ne' | 'lt' | 'le' | 'gt' | 'ge';

/**
 * The string operations that are a method of their first argument (`s.slice(…)`, `s.length`). Of undefined (an
 * array's element that was not there) each throws a TypeError, and does so as JS does: when the method is read, so
 * after the receiver and before any other argument is evaluated. Every backend takes this order from here.
 */
export const STR_RECEIVER_OPS: ReadonlySet<StrOp> = new Set<StrOp>([
    'length', 'charCodeAt', 'charAt', 'at', 'slice', 'substring', 'indexOf', 'lastIndexOf', 'includes', 'startsWith', 'endsWith', 'toUpperCase', 'toLowerCase',
]);

/** One component a query asks for, and whether the system may write it. */
export interface QueryArg {
    readonly comp: string;
    readonly mut: boolean;
}

export type BinOp = '+' | '-' | '*' | '/' | '%' | '<' | '<=' | '>' | '>=' | '==' | '!='
    | BitOp;

/**
 * JS's integer operators: each operand through ToInt32 (ToUint32 for `>>>`'s
 * result), the shift count masked to five bits, the result a number again.
 * `~x` lowers as `x ^ -1`, which is the same 32 bits.
 */
export type BitOp = '|' | '&' | '^' | '<<' | '>>' | '>>>';

export const BIT_OPS: ReadonlySet<BinOp> = new Set<BinOp>(['|', '&', '^', '<<', '>>', '>>>']);

/**
 * A place a value can be read from or written to. `Field` addresses a component
 * or resource by a path of names — `position.x` — which is what lets a later
 * pass turn it into one load at a constant offset.
 */
export type Place =
    | { readonly p: 'local'; readonly id: number }
    | { readonly p: 'field'; readonly base: Place; readonly path: readonly string[] };

export type LogicOp = '&&' | '||';

export type Expr =
    | { readonly e: 'const'; readonly value: number | boolean; readonly type: EirType }
    /** A string literal. Kept as its text: each backend turns it into its own
     *  representation — the text itself over live objects, the id elsewhere. */
    | { readonly e: 'str'; readonly value: string; readonly type: EirType }
    | { readonly e: 'read'; readonly place: Place; readonly type: EirType }
    | { readonly e: 'bin'; readonly op: BinOp; readonly l: Expr; readonly r: Expr; readonly type: EirType }
    | { readonly e: 'neg'; readonly v: Expr; readonly type: EirType }
    | { readonly e: 'not'; readonly v: Expr; readonly type: EirType }
    /** Separate from `bin` because both sides must NOT be evaluated. */
    | { readonly e: 'logic'; readonly op: LogicOp; readonly l: Expr; readonly r: Expr; readonly type: EirType }
    /** `a ? b : c`; like `logic`, only one arm runs. */
    | {
        readonly e: 'select';
        readonly cond: Expr;
        readonly then: Expr;
        readonly otherwise: Expr;
        readonly type: EirType;
    }
    /**
     * `resource.method(key)` with a compile-time key: a SERVICE asked one
     * question. Kept as itself rather than lowered here, because the backends
     * answer it differently — an interpreter over live objects calls the method,
     * and compiled code reads the bit a host mirrored the answer into.
     */
    | { readonly e: 'svc'; readonly base: Place; readonly method: string; readonly key: string | number; readonly type: EirType }
    /** A call. One node, parameterised by target — as `emit` is by record. */
    | { readonly e: 'call'; readonly target: CallTarget; readonly args: readonly Expr[]; readonly type: EirType }
    /**
     * `a[i]`: the element as a number, or NaN where JS gives undefined — an
     * index that is not a whole number in `[0, length)`. The two are the same
     * in arithmetic; a function that returns one returns NaN.
     */
    | { readonly e: 'index'; readonly arr: Place; readonly index: Expr; readonly type: EirType }
    | { readonly e: 'len'; readonly arr: Place; readonly type: EirType }
    /**
     * `{ x: a, y: b }`, every field of its shape given, in the order written: a
     * new object. A `struct` only where nothing else can hold it yet — a
     * `const`'s value, a `return`, a field of another literal — so a copy and
     * the object are the same thing; an `obj` anywhere, as it is counted.
     */
    | { readonly e: 'object'; readonly fields: readonly (readonly [string, Expr])[]; readonly type: EirType }
    /** A string literal in a module function. */
    | { readonly e: 'text'; readonly value: string; readonly type: EirType }
    | { readonly e: 'strop'; readonly op: StrOp; readonly args: readonly Expr[]; readonly type: EirType;
        /** Of 'plus': which side is the text of something that is no string. */ readonly made?: 0 | 1 }
    | { readonly e: 'lop'; readonly op: ListOp; readonly args: readonly Expr[]; readonly type: EirType }
    /** `undefined` (1) or `null` (2), of a type that may be it. */
    | { readonly e: 'nil'; readonly which: 1 | 2; readonly type: EirType }
    /** `v` typed otherwise as to `nil`: a plain value taken as one that may be nothing, or one that is not here read as plain. */
    | { readonly e: 'as'; readonly v: Expr; readonly type: EirType }
    /** `v`, an object, as one of another shape: a function value as its environment, and back. */
    | { readonly e: 'cast'; readonly v: Expr; readonly type: EirType }
    /** What JS does with an object it holds: only ever all that a `%host` function is (host.ts). */
    | { readonly e: 'host'; readonly op: HostOp; readonly name?: string; readonly args: readonly Expr[]; readonly type: EirType }
    /** `v` as one of several types: a value of one of them said to be it, or one of fewer of them. */
    | { readonly e: 'mix'; readonly v: Expr; readonly type: EirType }
    /** `v`, one of several types, as the one it is known to be. */
    | { readonly e: 'pick'; readonly v: Expr; readonly type: EirType }
    /** Whether `v`, one of several types, is of one of `kinds`. */
    | { readonly e: 'is'; readonly kinds: readonly MixKind[]; readonly v: Expr; readonly type: EirType;
        /** Of the objects, only this shape's. */ readonly shape?: string }
    /** (mix, mix) -> boolean `===`; (mix) -> boolean, whether it is true; (mix) -> string, of one that is no object. */
    | { readonly e: 'mop'; readonly op: 'eq' | 'truth' | 'text'; readonly args: readonly Expr[]; readonly type: EirType }
    /** A field an object of its kind does not have (`StructDef.family`): never read where TypeScript is right, and undefined where it is not. */
    | { readonly e: 'absent'; readonly type: EirType }
    /** Whether `v` is undefined (1), null (2) or either (3). */
    | { readonly e: 'isnil'; readonly which: Nil; readonly v: Expr; readonly type: EirType }
    /** `l === r` of two numbers or two booleans, either of which may be nothing: each nil is itself only. */
    | { readonly e: 'nileq'; readonly l: Expr; readonly r: Expr; readonly type: EirType }
    /** `v` held in local `id`, then `body`: a value read more than once in an expression that takes it once (`a ?? b`). */
    | { readonly e: 'bind'; readonly id: number; readonly v: Expr; readonly body: Expr; readonly type: EirType }
    /** `first` for what it does, then `body`: an assignment read as a value. */
    | { readonly e: 'seq'; readonly first: Expr; readonly body: Expr; readonly type: EirType }
    /** The module's variables, as one object: each is a field of it (`STATE`), so what holds of a field holds of one. */
    | { readonly e: 'state'; readonly type: EirType }
    /** `v`, the receiver of a method named `name`: where it is nothing, JS's TypeError before the arguments are taken. `write` for an element written. */
    | { readonly e: 'needs'; readonly v: Expr; readonly name: string; readonly write?: boolean; readonly type: EirType }
    /** A held typed array's operation; the array is the first argument but for `make` and `copy`. */
    | { readonly e: 'bop'; readonly op: BufOp; readonly args: readonly Expr[]; readonly type: EirType }
    /** `v`, a held typed array, as an `array`: its elements and length. A local's value, or a call's argument. */
    | { readonly e: 'view'; readonly v: Expr; readonly type: EirType }
    /** A Set's or a Map's operation; the collection is the first argument but for `make`. */
    | { readonly e: 'cop'; readonly op: CollOp; readonly args: readonly Expr[]; readonly type: EirType }
    /** `field` is the one `get` reads and `set` writes; `same` has none. */
    /** `lacks`: read of one of several types that not all have the field, for what a test said of it. */
    | { readonly e: 'oop'; readonly op: ObjOp; readonly args: readonly Expr[]; readonly field: string; readonly lacks?: boolean; readonly type: EirType };

export type CallTarget =
    /** A Math operation: one ECMAScript specifies exactly, or one asked of the JS beside it (JS_MATH). */
    | { readonly k: 'math'; readonly fn: MathFn }
    | { readonly k: 'fn'; readonly name: string };

/**
 * The Math operations ECMAScript specifies EXACTLY, so a backend can compute
 * them without disagreeing with the interpreter. sin/cos/tan/exp/log/pow are
 * implementation-defined and deliberately absent — see frontend.ts.
 */
/**
 * The Math CONSTANTS, which ECMAScript pins to an exact double each — unlike
 * `Math.sin`, whose result it leaves to the implementation. Folded rather than
 * loaded, and safe to fold because the value is the same number everywhere.
 */
export const MATH_CONSTS: readonly string[] = [
    'E', 'LN10', 'LN2', 'LOG10E', 'LOG2E', 'PI', 'SQRT1_2', 'SQRT2',
];

export const MATH_FNS = {
    abs: 1, floor: 1, ceil: 1, round: 1, trunc: 1, sqrt: 1, sign: 1,
    min: 2, max: 2,
    sin: 1, cos: 1,
    // Exact by their definitions: 32-bit multiply, leading zeros, nearest float.
    imul: 2, clz32: 1, fround: 1,
} as const;

/**
 * The ones ECMAScript leaves to the implementation, which the engine specifies
 * instead: reachable as `exact.sin`, never as `Math.sin`. Two implementations
 * of a trig function agreeing is luck; two of THESE agreeing is a gate.
 */
export const EXACT_FNS: readonly MathFn[] = ['sin', 'cos'];

/**
 * The rest of Math, which ECMAScript leaves to the implementation: compiled only where there is a JS beside what is
 * compiled to answer (`js.cos`), so both give one answer. How many numbers each takes; any number of them, -1.
 */
export const JS_MATH = {
    acos: 1, acosh: 1, asin: 1, asinh: 1, atan: 1, atanh: 1, atan2: 2, cbrt: 1, cos: 1, cosh: 1, exp: 1, expm1: 1, hypot: -1,
    log: 1, log1p: 1, log2: 1, log10: 1, pow: 2, sin: 1, sinh: 1, tan: 1, tanh: 1,
} as const;

export type MathFn = keyof typeof MATH_FNS | `js.${keyof typeof JS_MATH}`;

/** What `fn` is of JS's Math where it is one asked of it, or null. */
export const askedMath = (fn: string): keyof typeof JS_MATH | null => (fn.startsWith('js.') ? fn.slice(3) as keyof typeof JS_MATH : null);

export type Stmt =
    /**
     * Walk every row the query matches, binding the entity and one local per
     * component. The op that must survive to EIR-low as a strided walk.
     */
    | {
        readonly s: 'rowLoop';
        readonly query: Place;
        readonly entity: number | null;
        readonly binds: readonly number[];
        readonly body: readonly Stmt[];
    }
    /** `while (cond) body`; a `for` is one, its step written at the end of the
     *  body and before each `continue` in it, so `continue` needs no target. */
    | { readonly s: 'while'; readonly cond: Expr; readonly body: readonly Stmt[] }
    | { readonly s: 'assign'; readonly target: Place; readonly value: Expr }
    /** A call made for what it does, its result dropped. */
    | { readonly s: 'do'; readonly value: Expr }
    /** `a[i] = v`: converted as the array's constructor converts; an index
     *  outside it is no write at all, as in JS. */
    | { readonly s: 'store'; readonly arr: Place; readonly index: Expr; readonly value: Expr }
    /** `value` is null for a SYSTEM's early exit; a module function returns one. */
    | { readonly s: 'return'; readonly value: Expr | null }
    /** Only inside a row loop, where they mean the next row and no more rows. */
    | { readonly s: 'continue' }
    | { readonly s: 'break' }
    | { readonly s: 'let'; readonly id: number; readonly value: Expr }
    /**
     * `Math.random()`: advance the state at `state` and bind the draw to local
     * `id`. A statement rather than an expression, so two draws in one line are
     * taken in one order on every backend — C leaves operand order open.
     */
    | { readonly s: 'random'; readonly id: number; readonly state: Place }
    /**
     * Append one record to a channel. Commands are a QUEUE the runner flushes at
     * system end, not calls — so `despawn`, `spawn` and `EventWriter.send` are
     * one statement with the record name as data, rather than an opcode each.
     */
    | {
        readonly s: 'emit';
        readonly channel: Place;
        readonly record: string;
        readonly args: readonly Expr[];
    }
    | {
        readonly s: 'if';
        readonly cond: Expr;
        readonly then: readonly Stmt[];
        readonly otherwise: readonly Stmt[];
    }
    /** Leaves for the innermost `try` it is in, with `value` thrown: of type THROWN. */
    | { readonly s: 'throw'; readonly value: Expr }
    /** `body`, and if anything in it or in what it calls throws, `handler`, what was thrown in local `caught` (null: dropped). */
    | { readonly s: 'try'; readonly body: readonly Stmt[]; readonly caught: number | null; readonly handler: readonly Stmt[] }
    /** `body`, which a `leave` of its number goes on past, from inside any loop or try in it. */
    | { readonly s: 'block'; readonly id: number; readonly body: readonly Stmt[] }
    | { readonly s: 'leave'; readonly block: number };

/** The statements directly inside `s`, in each list it holds. */
export function bodiesOf(s: Stmt): readonly (readonly Stmt[])[] {
    switch (s.s) {
        case 'if': return [s.then, s.otherwise];
        case 'while': case 'rowLoop': case 'block': return [s.body];
        case 'try': return [s.body, s.handler];
        default: return [];
    }
}

/** A local's name and type; the name is for diagnostics and printing only. */
export interface Local {
    readonly id: number;
    readonly name: string;
    readonly type: EirType;
}

/** A module-level pure function over numbers and booleans. */
export interface EirFn {
    readonly name: string;
    readonly params: readonly Local[];
    readonly locals: readonly Local[];
    readonly body: readonly Stmt[];
    readonly ret: EirType;
    /** What it asks of JS, where that is all it is (host.ts). */
    readonly host?: HostCall;
}

export interface EirSystem {
    readonly name: string;
    /** Locals bound to the system's declared parameters, in declaration order. */
    readonly params: readonly Local[];
    readonly locals: readonly Local[];
    readonly body: readonly Stmt[];
}

/**
 * Where a shape's bytes live: `engine` is a C++ flat pool at EHT offsets with
 * 32-bit fields, `host` a JS-side record (ScriptStorage, resources) with 64.
 * Carried on the SHAPE so no consumer has to ask by name, which is how a table
 * grows one entry per surprise.
 */
export type Storage = 'engine' | 'host';

/**
 * How a leaf is stored. `f64` is a host record; the rest are what EHT says the
 * C++ struct holds, and the integer three are here so a refusal can NAME them
 * rather than the shape pretending the field does not exist.
 */
export type LeafEnc = 'f32' | 'f64' | 'bool8' | 'i32' | 'u32' | 'u8';

export function encBytes(enc: LeafEnc): number {
    switch (enc) {
        case 'f64': return 8;
        case 'bool8': case 'u8': return 1;
        default: return 4;
    }
}

/** One leaf field: what it computes as, how it is stored, and WHERE. */
export interface FieldSpec {
    readonly type: EirType;
    readonly enc: LeafEnc;
    /**
     * EHT's byte offset in the C++ struct; `null` for a host record, which has
     * no struct and is laid out by the ABI. Not derivable — a field EHT does
     * not expose leaves a gap in front of the ones it does, and reading across
     * it is a read of a DIFFERENT FIELD rather than an error.
     */
    readonly offset: number | null;
}

/** A component's field shape, flattened to leaf paths of one scalar each. */
export interface CompShape {
    readonly name: string;
    readonly storage: Storage;
    /** `position.x` -> its spec. Order is the declaration order EHT would give. */
    readonly fields: ReadonlyMap<string, FieldSpec>;
    /**
     * Every field a project resource's value holds, in declaration order, where some are not in `fields`: a string
     * or an object stays on the host, never in the block. What the shape digest names, as the runtime reads its keys.
     */
    readonly declared?: readonly string[];
}

/** What a host record's numbers are: JS objects, so f64 throughout. */
export const HOST_ENC: LeafEnc = 'f64';

/**
 * A call compiled code cannot make, recorded instead: a send on the synthetic
 * event channel `name` whose payload is the call's run-time values (`s0`, `s1`,
 * ...). The host makes the call from this template after the system, in order.
 */
export interface CallSite {
    readonly name: string;
    /** What the first method is called on: a resource by name, the system's Commands, or a namespace of the engine. */
    readonly receiver: { readonly kind: 'resource'; readonly name: string } | { readonly kind: 'commands' }
        | { readonly kind: 'engine'; readonly name: string };
    /** Each method in turn, called on what the one before returned. */
    readonly chain: readonly { readonly method: string; readonly args: readonly CallArg[] }[];
    /** How to read each payload value back: a string slot carries the engine's id for it. */
    readonly slots: readonly ('number' | 'boolean' | 'string')[];
}

export type CallArg =
    | { readonly k: 'slot'; readonly index: number }
    | { readonly k: 'value'; readonly value: number | boolean | string }
    | { readonly k: 'component'; readonly name: string }
    | { readonly k: 'resource'; readonly name: string }
    | { readonly k: 'object'; readonly entries: readonly (readonly [string, CallArg])[] };

/** The synthetic event channels deferred calls are sent on. */
export const CALL_CHANNEL_PREFIX = 'call:';

export interface EirModule {
    readonly systems: readonly EirSystem[];
    readonly comps: ReadonlyMap<string, CompShape>;
    readonly fns: ReadonlyMap<string, EirFn>;
    /** Event payloads, by declared name. A separate namespace from components:
     *  a program may name one of each the same thing without meaning one. */
    readonly events: ReadonlyMap<string, CompShape>;
    /** Resources the PROJECT declared, as opposed to the engine's own. Their
     *  layout is derived from the declaration, so nothing adapts to each one. */
    readonly userResources: ReadonlySet<string>;
    /** Every deferred call a lowered system makes, by channel name. */
    readonly calls?: ReadonlyMap<string, CallSite>;
    /** The object shapes a helper compiled whole uses, by name. */
    readonly structs?: ReadonlyMap<string, StructDef>;
}

// =============================================================================
// printing — an EIR dump is the first thing anyone debugging this will read
// =============================================================================

export function typeName(t: EirType): string {
    if (t.nil) return `${typeName(withNil(t, 0))}${t.nil & 1 ? ' | undefined' : ''}${t.nil & 2 ? ' | null' : ''}`;
    switch (t.k) {
        case 'comp': return `comp<${t.name}>`;
        case 'res': return `res<${t.name}>`;
        case 'service': return `service<${t.name}>`;
        case 'channel': return `channel<${t.name}>`;
        case 'array': return `array<${t.elem}>`;
        case 'buf': return CTOR_OF[t.elem];
        case 'mix': return t.open ? 'unknown' : `(${t.of.map(typeName).join(' | ')})`;
        case 'struct': return `struct<${t.name}>`;
        case 'string': return 'string';
        case 'list': return `${typeName(t.elem)}[]`;
        case 'set': return `${t.weak ? 'weak ' : ''}set<${typeName(t.key)}>`;
        case 'map': return `${t.weak ? 'weak ' : ''}${t.table ? 'table' : 'map'}<${typeName(t.key)}, ${typeName(t.value)}>`;
        case 'obj': return `obj<${t.name}>`;
        case 'query': return `query<${t.args.map((a) => (a.mut ? `mut ${a.comp}` : a.comp)).join(', ')}>`;
        default: return t.k;
    }
}

function placeName(p: Place, locals: ReadonlyMap<number, Local>): string {
    if (p.p === 'local') return locals.get(p.id)?.name ?? `%${p.id}`;
    return `${placeName(p.base, locals)}.${p.path.join('.')}`;
}

function exprText(e: Expr, locals: ReadonlyMap<number, Local>): string {
    switch (e.e) {
        case 'const': return String(e.value);
        case 'str': return JSON.stringify(e.value);
        case 'read': return placeName(e.place, locals);
        case 'index': return `${placeName(e.arr, locals)}[${exprText(e.index, locals)}]`;
        case 'len': return `${placeName(e.arr, locals)}.length`;
        case 'object': return `{ ${e.fields.map(([k, v]) => `${k}: ${exprText(v, locals)}`).join(', ')} }`;
        case 'text': return JSON.stringify(e.value);
        case 'strop': return `${e.op}(${e.args.map((a) => exprText(a, locals)).join(', ')})`;
        case 'lop': return `list.${e.op}(${e.args.map((a) => exprText(a, locals)).join(', ')})`;
        case 'bop': return `buf.${e.op}(${e.args.map((a) => exprText(a, locals)).join(', ')})`;
        case 'view': return `view(${exprText(e.v, locals)})`;
        case 'cop': return `coll.${e.op}(${e.args.map((a) => exprText(a, locals)).join(', ')})`;
        case 'oop':
            return e.op === 'get' ? `${exprText(e.args[0]!, locals)}.${e.field}`
                : e.op === 'set' ? `${exprText(e.args[0]!, locals)}.${e.field} := ${exprText(e.args[1]!, locals)}`
                    : `same(${exprText(e.args[0]!, locals)}, ${exprText(e.args[1]!, locals)})`;
        case 'bin':
        case 'logic': return `(${exprText(e.l, locals)} ${e.op} ${exprText(e.r, locals)})`;
        case 'nil': return e.which === 1 ? 'undefined' : 'null';
        case 'state': return 'module';
        case 'seq': return `(${exprText(e.first, locals)}, ${exprText(e.body, locals)})`;
        case 'cast': case 'mix': return exprText(e.v, locals);
        case 'host': return `host.${e.op} ${e.name ?? ''}(${e.args.map((a) => exprText(a, locals)).join(', ')})`;
        case 'pick': return `(${exprText(e.v, locals)} as ${typeName(e.type)})`;
        case 'is': return `(${exprText(e.v, locals)} is ${e.kinds.join('|')})`;
        case 'mop': return `mix.${e.op}(${e.args.map((a) => exprText(a, locals)).join(', ')})`;
        case 'absent': return 'absent';
        case 'needs': return `${exprText(e.v, locals)}!`;
        case 'as': return `(${exprText(e.v, locals)} as ${typeName(e.type)})`;
        case 'isnil': return `isnil${e.which}(${exprText(e.v, locals)})`;
        case 'nileq': return `(${exprText(e.l, locals)} === ${exprText(e.r, locals)})`;
        case 'bind': return `(${locals.get(e.id)?.name ?? `%${e.id}`} := ${exprText(e.v, locals)}; ${exprText(e.body, locals)})`;
        case 'neg': return `-${exprText(e.v, locals)}`;
        case 'not': return `!${exprText(e.v, locals)}`;
        case 'select':
            return `(${exprText(e.cond, locals)} ? ${exprText(e.then, locals)} : ${exprText(e.otherwise, locals)})`;
        case 'svc':
            return `${placeName(e.base, locals)}.${e.method}(${JSON.stringify(e.key)})`;
        case 'call': {
            const name = e.target.k === 'math' ? e.target.fn : e.target.name;
            return `${name}(${e.args.map((a) => exprText(a, locals)).join(', ')})`;
        }
    }
}

function stmtText(s: Stmt, locals: ReadonlyMap<number, Local>, indent: string): string[] {
    const inside = (body: readonly Stmt[]): string[] => body.flatMap((b) => stmtText(b, locals, `${indent}  `));
    switch (s.s) {
        case 'throw': return [`${indent}throw ${exprText(s.value, locals)}`];
        case 'try': return [`${indent}try {`, ...inside(s.body), `${indent}} catch (${s.caught === null ? '' : locals.get(s.caught)?.name ?? `%${s.caught}`}) {`, ...inside(s.handler), `${indent}}`];
        case 'block': return [`${indent}block ${s.id} {`, ...inside(s.body), `${indent}}`];
        case 'leave': return [`${indent}leave ${s.block}`];
        case 'rowLoop': {
            const names = s.binds.map((b) => locals.get(b)?.name ?? `%${b}`);
            const ent = s.entity === null ? '_' : (locals.get(s.entity)?.name ?? `%${s.entity}`);
            const head = `${indent}rowLoop ${placeName(s.query, locals)} -> (${ent}, ${names.join(', ')}) {`;
            const body = s.body.flatMap((b) => stmtText(b, locals, `${indent}  `));
            return [head, ...body, `${indent}}`];
        }
        case 'assign':
            return [`${indent}${placeName(s.target, locals)} = ${exprText(s.value, locals)}`];
        case 'do':
            return [`${indent}${exprText(s.value, locals)}`];
        case 'store':
            return [`${indent}${placeName(s.arr, locals)}[${exprText(s.index, locals)}] = ${exprText(s.value, locals)}`];
        case 'let':
            return [`${indent}let ${locals.get(s.id)?.name ?? `%${s.id}`} = ${exprText(s.value, locals)}`];
        case 'random':
            return [`${indent}let ${locals.get(s.id)?.name ?? `%${s.id}`} = random(${placeName(s.state, locals)})`];
        case 'return':
            return [s.value ? `${indent}return ${exprText(s.value, locals)}` : `${indent}return`];
        case 'while':
            return [`${indent}while ${exprText(s.cond, locals)} {`,
                ...s.body.flatMap((b) => stmtText(b, locals, `${indent}  `)), `${indent}}`];
        case 'continue': return [`${indent}continue`];
        case 'break': return [`${indent}break`];
        case 'emit':
            return [`${indent}emit ${placeName(s.channel, locals)}.${s.record}(`
                + `${s.args.map((a) => exprText(a, locals)).join(', ')})`];
        case 'if': {
            const out = [`${indent}if ${exprText(s.cond, locals)} {`];
            out.push(...s.then.flatMap((b) => stmtText(b, locals, `${indent}  `)));
            if (s.otherwise.length > 0) {
                out.push(`${indent}} else {`);
                out.push(...s.otherwise.flatMap((b) => stmtText(b, locals, `${indent}  `)));
            }
            out.push(`${indent}}`);
            return out;
        }
    }
}

export function printFn(fn: EirFn): string {
    const byId = new Map<number, Local>();
    for (const l of [...fn.params, ...fn.locals]) byId.set(l.id, l);
    const params = fn.params.map((p) => `${p.name}: ${typeName(p.type)}`).join(', ');
    return [
        `fn ${fn.name}(${params}) -> ${typeName(fn.ret)} {`,
        ...fn.body.flatMap((s) => stmtText(s, byId, '  ')),
        '}',
    ].join('\n');
}

export function printSystem(sys: EirSystem): string {
    const byId = new Map<number, Local>();
    for (const l of [...sys.params, ...sys.locals]) byId.set(l.id, l);
    const params = sys.params.map((p) => `${p.name}: ${typeName(p.type)}`).join(', ');
    return [
        `system ${sys.name}(${params}) {`,
        ...sys.body.flatMap((s) => stmtText(s, byId, '  ')),
        '}',
    ].join('\n');
}

/** Every `bind` inside `e`, itself included: locals an expression writes, which a scan of statements alone misses. */
export function bindsIn(e: Expr, out: { readonly id: number; readonly v: Expr }[] = []): { readonly id: number; readonly v: Expr }[] {
    eachExpr(e, (x) => { if (x.e === 'bind') out.push(x); });
    return out;
}

/** Whether `e` reads a local of `ids`. */
export function readsLocal(e: Expr, ids: ReadonlySet<number>): boolean {
    let found = false;
    const root = (p: Place): number => (p.p === 'local' ? p.id : root(p.base));
    eachExpr(e, (x) => { if (x.e === 'read' && ids.has(root(x.place))) found = true; });
    return found;
}

/** `visit` for `e` and every expression inside it, outermost first. */
export function eachExpr(e: Expr, visit: (x: Expr) => void): void {
    visit(e);
    for (const x of partsOf(e)) eachExpr(x, visit);
}

/** The expressions directly inside `e`, in the order they are evaluated. */
export function partsOf(e: Expr): readonly Expr[] {
    switch (e.e) {
        case 'bin': case 'logic': case 'nileq': return [e.l, e.r];
        case 'neg': case 'not': case 'as': case 'isnil': case 'needs': case 'view': case 'cast': case 'mix': case 'pick': case 'is': return [e.v];
        case 'bind': return [e.v, e.body];
        case 'seq': return [e.first, e.body];
        case 'select': return [e.cond, e.then, e.otherwise];
        case 'index': return [e.index];
        case 'object': return e.fields.map(([, v]) => v);
        case 'call': case 'strop': case 'lop': case 'cop': case 'oop': case 'bop': case 'mop': case 'host': return e.args;
        case 'const': case 'str': case 'read': case 'len': case 'text': case 'svc': case 'nil': case 'state': case 'absent': return [];
    }
}

/** The expressions a statement evaluates itself, not those of the statements inside it. */
export function exprsOf(s: Stmt): readonly Expr[] {
    switch (s.s) {
        case 'let': case 'assign': case 'do': return [s.value];
        case 'return': return s.value ? [s.value] : [];
        case 'store': return [s.index, s.value];
        case 'emit': return s.args;
        case 'if': case 'while': return [s.cond];
        case 'throw': return [s.value];
        case 'random': case 'rowLoop': case 'break': case 'continue': case 'try': case 'block': case 'leave': return [];
    }
}
