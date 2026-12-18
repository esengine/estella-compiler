// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    codegen/refParts.ts
 * @brief   Which parts of the counted runtime a module holds, read once from what its functions hold.
 *
 * @details A module of functions (functions.ts) and the helpers of a module of systems (systems.ts) take
 *          their runtime from one answer, so a value one of them can hold the other can too.
 */
import { allocRuntime, listRuntime, objectListRuntime, objectRuntime, refRuntime, stringListRuntime, stringRuntime } from '../runtime';
import type { EirFn, StructDef } from '../eir';

/** The counted values a module holds: strings, arrays of numbers, objects, and arrays of objects or strings. */
export interface RefParts {
    readonly strings: boolean;
    readonly lists: boolean;
    readonly objects: boolean;
    readonly objectLists: boolean;
    readonly stringLists: boolean;
}

/** What `fns` hold, with the shapes held by reference, whose fields may be arrays. */
export function refPartsOf(fns: readonly EirFn[], boxed: readonly StructDef[]): RefParts {
    const shown = JSON.stringify([fns, boxed]);
    const objectLists = shown.includes('"k":"list","elem":{"k":"obj"');
    return {
        strings: shown.includes('"k":"string"'),
        lists: shown.includes('"k":"list","elem":{"k":"f64"}'),
        objects: objectLists || shown.includes('"k":"obj"'),
        objectLists,
        stringLists: shown.includes('"k":"list","elem":{"k":"string"'),
    };
}

/** Whether the module holds any counted value, and so the state and runtime they need. */
export function counted(p: RefParts): boolean {
    return p.strings || p.lists || p.objects;
}

/** Whether a function of the module may throw: an object's field, or a method of a string an array may lack. */
export function mayThrow(p: RefParts): boolean {
    return p.objects || p.stringLists;
}

/** The runtime C for those parts, in the order each needs the one before. */
export function refRuntimeOf(p: RefParts): string {
    return [
        counted(p) || p.objectLists ? allocRuntime() + refRuntime() : '',
        p.strings ? stringRuntime() : '',
        p.lists ? listRuntime() : '',
        mayThrow(p) ? objectRuntime() : '',
        p.objectLists ? objectListRuntime() : '',
        p.stringLists ? stringListRuntime() : '',
    ].join('');
}
