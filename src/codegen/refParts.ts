// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    codegen/refParts.ts
 * @brief   Which parts of the counted runtime a module holds, read once from what its functions hold.
 *
 * @details A module of functions (functions.ts) and the helpers of a module of systems (systems.ts) take
 *          their runtime from one answer, so a value one of them can hold the other can too.
 */
import {
    allocRuntime, anyListRuntime, anyRuntime, collRuntime, errorRuntime, bufRuntime, cycleKinds, cycleRuntime, collectionKeysRuntime, collectionRuntime, listRuntime, objectListRuntime, objectRuntime, refRuntime,
    stringListRuntime, stringRuntime, caseRuntime, strnumRuntime, type CollKey, type CollVal,
} from '../runtime';
import { collKind, heldBy, nativeElem, cyclicShapes, type EirFn, type EirType, type StructDef } from '../eir';

/** The counted values a module holds: strings, arrays of numbers, objects, and arrays of objects or strings. */
export interface RefParts {
    readonly strings: boolean;
    /** A string is made of another in the other case. */
    readonly cases: boolean;
    /** Whether a number is read out of a text, or written as more than its own text. */
    readonly numbers: boolean;
    readonly lists: boolean;
    readonly objects: boolean;
    readonly objectLists: boolean;
    readonly stringLists: boolean;
    /** A string may be undefined or null: an array of them lacks one, or a type says so. A method of one may throw. */
    readonly nilStrings: boolean;
    /** Values of one of several types. */
    readonly mixes: boolean;
    /** It throws values of its own, or catches. */
    readonly errors: boolean;
    /** Arrays of what no other array holds. */
    readonly anyLists: boolean;
    /** Its types allow values that hold each other. */
    readonly cycles: boolean;
    /** Typed arrays held by reference. */
    readonly bufs: boolean;
    /** WeakMaps and WeakSets: an object let go of leaves them. */
    readonly weak: boolean;
    /** Values of any type: an object says which shape it is. */
    readonly open: boolean;
    /** Each kind of Set (`n`, `s`) and Map (`nn`, `so`, ...) held: a key, then a Map's value. */
    readonly collections: readonly string[];
    /** The kinds of Set, Map and table a caller hands over or is handed (`crossing`). */
    readonly tables: readonly string[];
}

/** What `fns` hold, with the shapes held by reference, whose fields may be arrays. */
export function refPartsOf(fns: readonly EirFn[], boxed: readonly StructDef[]): RefParts {
    const shown = JSON.stringify([fns, boxed]);
    const { anyLists, boxes } = boxesIn([fns, boxed]);
    const mixes = boxes || shown.includes('"e":"host"') || shown.includes('"k":"mix"');
    const open = shown.includes('"open":true');
    const collections = collectionsIn([fns, boxed]);
    const objectLists = shown.includes('"k":"list","elem":{"k":"obj"');
    return {
        // One of several types is made a string by the runtime that says which it is.
        strings: shown.includes('"k":"string"') || mixes,
        numbers: /"op":"(?:toNumber|parseFloat|parseInt|toFixed|toRadix)"/.test(shown),
        cases: shown.includes('"op":"toUpperCase"') || shown.includes('"op":"toLowerCase"'),
        mixes,
        // What JS throws is thrown here.
        errors: shown.includes('"e":"host"') || shown.includes('"s":"throw"') || shown.includes('"s":"try"'),
        anyLists,
        lists: shown.includes('"k":"list","elem":{"k":"f64"}'),
        // A method's receiver that may be nothing throws, which the objects' runtime does.
        objects: open || objectLists || shown.includes('"k":"obj"') || shown.includes('"e":"needs"'),
        objectLists,
        stringLists: shown.includes('"k":"list","elem":{"k":"string"'),
        nilStrings: shown.includes('"k":"list","elem":{"k":"string"') || shown.includes('"k":"string","nil"'),
        // An array or a Map of values of any type may hold itself with no object between.
        cycles: cyclicShapes(new Map(boxed.map((d) => [d.name, d]))).size > 0 || (open && (anyLists || collections.length > 0)),
        open,
        weak: shown.includes('"weak":true'),
        bufs: shown.includes('"k":"buf"'),
        collections,
        tables: [],
    };
}

/** Whether what a module holds has arrays of boxed elements, or anything boxed at all: a collection's keys or values too. */
function boxesIn(held: unknown): { anyLists: boolean; boxes: boolean } {
    const out = { anyLists: false, boxes: false };
    const visit = (x: unknown): void => {
        if (typeof x !== 'object' || x === null) return;
        const t = x as EirType;
        if (t.k === 'list' && t.elem && !nativeElem(t.elem)) out.anyLists = out.boxes = true;
        if ((t.k === 'set' || t.k === 'map') && collKind(t).includes('m')) out.boxes = true;
        for (const v of x instanceof Map ? x.values() : Object.values(x)) visit(v);
    };
    visit(held);
    return out;
}

/** The kinds of Set and Map held anywhere in what a module holds. */
function collectionsIn(held: unknown): string[] {
    const out = new Set<string>();
    const visit = (x: unknown): void => {
        if (typeof x !== 'object' || x === null) return;
        const { k } = x as { readonly k?: string };
        if (k === 'set' || k === 'map') out.add(collKind(x as EirType));
        for (const v of x instanceof Map ? x.values() : Object.values(x)) visit(v);
    };
    visit(held);
    return [...out].sort();
}

/** The kinds of Set, Map and table that `fns` take or answer, at any depth. */
export function crossing(fns: readonly EirFn[], structs: ReadonlyMap<string, StructDef>): string[] {
    const out = new Set<string>(), seen = new Set<string>();
    const visit = (t: EirType): void => {
        if (t.k === 'obj') { if (seen.has(t.name)) return; seen.add(t.name); }
        if (t.k === 'set' || t.k === 'map') out.add(collKind(t));
        if (t.k !== 'mix' || !t.open) for (const x of heldBy(t, structs)) visit(x);
    };
    for (const f of fns) { visit(f.ret); for (const p of f.params) visit(p.type); }
    return [...out].sort();
}

/** Whether the module holds any counted value, and so the state and runtime they need. */
export function counted(p: RefParts): boolean {
    return p.strings || p.lists || p.objects || p.bufs || p.mixes || p.collections.length > 0;
}

/** Whether a function of the module may throw: an object's field, or a method of a string an array may lack. */
export function mayThrow(p: RefParts): boolean {
    return p.objects || p.nilStrings || p.bufs;
}

/** The runtime C for those parts, in the order each needs the one before. */
export function refRuntimeOf(p: RefParts): string {
    return [
        p.open ? '#define ES_SHAPES 1\n' : '',
        p.weak ? '#define ES_WEAK 1\n' : '',
        counted(p) || p.objectLists ? allocRuntime() + refRuntime() : '',
        p.cycles ? cycleRuntime() : '',
        p.strings ? stringRuntime() : '',
        p.cases ? caseRuntime() : '',
        p.numbers ? strnumRuntime() : '',
        p.lists ? listRuntime() : '',
        mayThrow(p) ? objectRuntime() : '',
        p.objectLists ? objectListRuntime() : '',
        p.stringLists ? stringListRuntime() : '',
        p.bufs ? bufRuntime(p.lists) : '',
        p.collections.length > 0 ? collRuntime() : '',
        p.mixes ? anyRuntime([...(p.lists ? ['LIST'] : []), ...(p.objectLists ? ['OLIST'] : []), ...(p.stringLists ? ['SLIST'] : []), ...(p.objects ? ['OBJ'] : []), ...(p.bufs ? ['BUF'] : []),
            ...(p.anyLists ? ['ALIST'] : []), ...(p.collections.length > 0 ? ['COLL'] : [])]) : '',
        p.anyLists ? anyListRuntime() : '',
        p.errors ? errorRuntime() : '',
        p.collections.length > 0 ? collectionKeysRuntime(p.collections.some((c) => c[0] === 'm')) : '',
        ...p.collections.map((c) => collectionRuntime(c[0] as CollKey, (c[1] ?? null) as CollVal | null)),
        p.cycles ? cycleKinds(p.objectLists, p.anyLists, p.collections.length > 0) : '',
    ].join('');
}
