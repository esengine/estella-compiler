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
    allocRuntime, anyRuntime, bufRuntime, cycleKinds, cycleRuntime, collectionKeysRuntime, collectionRuntime, listRuntime, objectListRuntime, objectRuntime, refRuntime,
    stringListRuntime, stringRuntime, type CollKey, type CollVal,
} from '../runtime';
import { collKind, cyclicShapes, type EirFn, type EirType, type StructDef } from '../eir';

/** The counted values a module holds: strings, arrays of numbers, objects, and arrays of objects or strings. */
export interface RefParts {
    readonly strings: boolean;
    readonly lists: boolean;
    readonly objects: boolean;
    readonly objectLists: boolean;
    readonly stringLists: boolean;
    /** A string may be undefined or null: an array of them lacks one, or a type says so. A method of one may throw. */
    readonly nilStrings: boolean;
    /** Values of one of several types. */
    readonly mixes: boolean;
    /** Its types allow values that hold each other. */
    readonly cycles: boolean;
    /** Typed arrays held by reference. */
    readonly bufs: boolean;
    /** Each kind of Set (`n`, `s`) and Map (`nn`, `so`, ...) held: a key, then a Map's value. */
    readonly collections: readonly string[];
    /** The kinds of Map a table is. */
    readonly tables: readonly string[];
}

/** What `fns` hold, with the shapes held by reference, whose fields may be arrays. */
export function refPartsOf(fns: readonly EirFn[], boxed: readonly StructDef[]): RefParts {
    const shown = JSON.stringify([fns, boxed]);
    const mixes = shown.includes('"k":"mix"');
    const objectLists = shown.includes('"k":"list","elem":{"k":"obj"');
    return {
        // One of several types is made a string by the runtime that says which it is.
        strings: shown.includes('"k":"string"') || mixes,
        mixes,
        lists: shown.includes('"k":"list","elem":{"k":"f64"}'),
        // A method's receiver that may be nothing throws, which the objects' runtime does.
        objects: objectLists || shown.includes('"k":"obj"') || shown.includes('"e":"needs"'),
        objectLists,
        stringLists: shown.includes('"k":"list","elem":{"k":"string"'),
        nilStrings: shown.includes('"k":"list","elem":{"k":"string"') || shown.includes('"k":"string","nil"'),
        cycles: cyclicShapes(new Map(boxed.map((d) => [d.name, d]))).size > 0,
        bufs: shown.includes('"k":"buf"'),
        collections: collectionsIn([fns, boxed]),
        tables: collectionsIn([fns, boxed], true),
    };
}

/** The kinds of Set and Map held anywhere in what a module holds. */
function collectionsIn(held: unknown, tables = false): string[] {
    const out = new Set<string>();
    const visit = (x: unknown): void => {
        if (typeof x !== 'object' || x === null) return;
        const { k, table } = x as { readonly k?: string; readonly table?: boolean };
        if (tables ? table : k === 'set' || k === 'map') out.add(collKind(x as EirType));
        for (const v of x instanceof Map ? x.values() : Object.values(x)) visit(v);
    };
    visit(held);
    return [...out].sort();
}

/** Whether the module holds any counted value, and so the state and runtime they need. */
export function counted(p: RefParts): boolean {
    return p.strings || p.lists || p.objects || p.bufs || p.collections.length > 0;
}

/** Whether a function of the module may throw: an object's field, or a method of a string an array may lack. */
export function mayThrow(p: RefParts): boolean {
    return p.objects || p.nilStrings || p.bufs;
}

/** The runtime C for those parts, in the order each needs the one before. */
export function refRuntimeOf(p: RefParts): string {
    return [
        counted(p) || p.objectLists ? allocRuntime() + refRuntime() : '',
        p.cycles ? cycleRuntime() : '',
        p.strings ? stringRuntime() : '',
        p.lists ? listRuntime() : '',
        mayThrow(p) ? objectRuntime() : '',
        p.objectLists ? objectListRuntime() : '',
        p.stringLists ? stringListRuntime() : '',
        p.bufs ? bufRuntime(p.lists) : '',
        p.mixes ? anyRuntime([...(p.lists ? ['LIST'] : []), ...(p.objectLists ? ['OLIST'] : []), ...(p.stringLists ? ['SLIST'] : []), ...(p.objects ? ['OBJ'] : []), ...(p.bufs ? ['BUF'] : [])]) : '',
        p.collections.length > 0 ? collectionKeysRuntime() : '',
        ...p.collections.map((c) => collectionRuntime(c[0] as CollKey, (c[1] ?? null) as CollVal | null)),
        p.cycles ? cycleKinds(p.objectLists, p.collections) : '',
    ].join('');
}
