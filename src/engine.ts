// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    engine.ts
 * @brief   What the compiler needs to know about the engine it compiles for.
 *
 * @details The compiler owns the language: the TypeScript subset, EIR, the
 *          verifier, the interpreter and the C it emits. It owns NO engine data.
 *          Component layouts, resource blocks, the ABI's struct sizes and the
 *          digests a loader compares all have one author on the engine side, and
 *          a second copy here is exactly the drift the handshake exists to catch.
 *
 *          So the engine hands them over once, with `installEngine`, before
 *          anything is lowered. Everything in this package reads them through
 *          `engine()`, which refuses to answer rather than guess when nothing
 *          was installed.
 */

/** A leaf type as EHT writes it. */
export type EngineFieldType =
    'f32' | 'i32' | 'u32' | 'bool' | 'u8' | 'vec2' | 'uvec2' | 'vec3' | 'vec4' | 'quat' | 'color' | 'struct';

/** One member of a registered POD struct field, at an offset relative to the field. */
export interface EngineStructMember {
    readonly name: string;
    readonly type: EngineFieldType;
    readonly offset: number;
}

/** One field of an engine component, at the offset the C++ struct puts it. */
export interface EngineField {
    readonly name: string;
    readonly type: EngineFieldType;
    readonly offset: number;
    readonly members?: readonly EngineStructMember[];
}

/** An engine component's layout: EHT's table entry. */
export interface EngineComponentLayout {
    readonly ptrFn?: string;
    readonly fields: readonly EngineField[];
}

/** One member of a resource's block, in layout order. */
export type EngineResourceMember =
    | { readonly kind: 'scalar'; readonly name: string; readonly offset: number }
    | { readonly kind: 'bits'; readonly name: string; readonly offset: number; readonly bits: number };

/** A project shape as the shape digest reads it: its name and field order. */
export interface ShapeDigestInput {
    readonly name: string;
    readonly fields: readonly string[];
}

export interface EngineResources {
    /** Every resource with a layout, which is what tells a host shape from a component. */
    readonly names: readonly string[];
    /** A resource's declared scalar fields and their defaults, in declaration order. */
    declared(name: string): Readonly<Record<string, number | boolean>> | null;
    /** A resource's block, member by member, or null if it has no layout. */
    layout(name: string): readonly EngineResourceMember[] | null;
    /** How many bytes a resource's block takes, bit sets included. */
    blockBytes(name: string): number;
    /** Where `resource.method(key)` reads: a byte offset and a bit, or null. */
    methodBit(resource: string, method: string, key: string | number): { readonly offset: number; readonly bit: number } | null;
}

/** The ABI's struct sizes and command kinds, which the emitted header lays out. */
export interface EngineAbi {
    readonly SYSCTX_WORDS: number;
    readonly QUERYROWS_WORDS: number;
    readonly EVENT_OUT_WORDS: number;
    readonly CMD_WORDS: number;
    readonly CMD_DESPAWN: number;
    readonly CMD_REMOVE: number;
    /** Everything about the engine a module bakes in, at one address width. */
    engineAbiDigest(addressBytes: 4 | 8): string;
    /** The project shapes a module names. */
    projectShapeDigest(shapes: readonly ShapeDigestInput[]): string;
    /** The hash both digests use, so a third value built here agrees with them. */
    fnv1a64(text: string): string;
}

/** The polynomial `exact.sin` / `exact.cos` evaluate, coefficient by coefficient. */
export interface EngineExactCoefficients {
    readonly PIO2_HI: number;
    readonly PIO2_LO: number;
    readonly TWO_OVER_PI: number;
    readonly S1: number; readonly S2: number; readonly S3: number;
    readonly S4: number; readonly S5: number; readonly S6: number;
    readonly C1: number; readonly C2: number; readonly C3: number;
    readonly C4: number; readonly C5: number; readonly C6: number;
}

export interface EngineExact {
    readonly coefficients: EngineExactCoefficients;
    /**
     * Set when the engine's builds run a project's `Math.sin` and `Math.cos` as
     * `sin` and `cos` here: then both roads compute one function, and a compiled
     * `Math.sin` is as exact as a compiled `exact.sin`. Unset, `Math.sin` is the
     * host's, which no compiled build can promise to match.
     */
    readonly replacesMath?: boolean;
    /** The interpreted answer the emitted C must match bit for bit. */
    sin(x: number): number;
    cos(x: number): number;
}

/**
 * A script string field is stored as `id(text)`: a whole number below 2^53, never 0.
 *
 * Compiled code only compares a field with a literal and assigns a literal, so
 * the engine may drop any id no field holds. `CModule.strings` lists the
 * literals for the engine to register first, and refuse on a collision.
 */
export interface EngineStrings {
    id(text: string): number;
}

/** What one field of a script component holds, in its f64 slot. */
export type ScriptFieldKind = 'number' | 'boolean' | 'string';

/**
 * Compiled `Math.random`: mulberry32, its state (a signed 32-bit integer) the
 * one f64 field `state` of an engine resource, as a module has no data. The
 * emitted C draws exactly what `next` and `value` describe.
 */
export interface EngineRandom {
    readonly resource: string;
    /** The state after `state`. */
    next(state: number): number;
    /** The number in [0, 1) a state stands for. */
    value(state: number): number;
}

export interface EngineFacts {
    /** Every engine component, by name. */
    readonly components: Readonly<Record<string, EngineComponentLayout>>;
    /**
     * Components the engine defines in script rather than in its native core:
     * each one's fields in slot order, as its script storage lays them out. A
     * project's own components come from the project's source; these do not.
     */
    readonly scriptComponents?: Readonly<Record<string, readonly (readonly [string, ScriptFieldKind])[]>>;
    /**
     * Resources the engine defines in script: each one's fields, in the order its
     * runtime reads them off the value. Mirrored like a project's own resource,
     * so the manifest carries the order.
     */
    readonly scriptResources?: Readonly<Record<string, readonly (readonly [string, 'number' | 'boolean'])[]>>;
    readonly resources: EngineResources;
    readonly abi: EngineAbi;
    readonly exact: EngineExact;
    /** Absent when the engine's script storage cannot hold a string field: a
     *  component with one is then refused, as it was before strings existed. */
    readonly strings?: EngineStrings;
    /** Absent when the engine gives compiled code no random state: `Math.random` is then refused. */
    readonly random?: EngineRandom;
    /** The engine's numeric enums by the name its module exports: each member's value, a compile-time constant. */
    readonly enums?: Readonly<Record<string, Readonly<Record<string, number>>>>;
    /**
     * Namespaces the engine's module exports whose methods a compiled system may
     * call, and which: each sets state no compiled code reads and never throws,
     * so the host making the call once the system returns, in order with its
     * other deferred calls, is the call made where it was written.
     */
    readonly calls?: Readonly<Record<string, readonly string[]>>;
}

let installed: EngineFacts | null = null;

/** Hand the compiler its engine. Call once, before lowering anything. */
export function installEngine(facts: EngineFacts): void {
    installed = facts;
}

/** Forget the installed engine: the language layer then runs against `NO_ENGINE`. */
export function uninstallEngine(): void {
    installed = null;
}

/** The installed engine; throws if none was installed. */
/** What a fact of no engine answers when something asks for it anyway. */
function none(what: string): never {
    throw new Error(`compiler: ${what}, and no engine is installed — the language layer has none of its own`);
}

/**
 * The facts a program compiles against when no engine is installed: no
 * components, no resources, no strings, no random state, no exact sin and cos.
 * What is left is the language — numbers, booleans and functions — which is all
 * `lowerModule` needs.
 */
export const NO_ENGINE: EngineFacts = {
    components: {},
    resources: {
        names: [], declared: () => null, layout: () => null, blockBytes: () => 0, methodBit: () => null,
    },
    get abi(): EngineAbi { return none('an ECS ABI was asked for'); },
    exact: {
        replacesMath: false,
        get coefficients(): EngineExactCoefficients { return none('exact trigonometry was asked for'); },
        sin: () => none('exact sin was asked for'),
        cos: () => none('exact cos was asked for'),
    },
};

/**
 * Run `fn` against the installed engine, or against `NO_ENGINE` when there is
 * none: the language layer's entry points work either way, and an engine's
 * facts (its exact sin and cos, say) apply when one is there.
 */
export function withAnyEngine<T>(fn: () => T): T {
    if (installed) return fn();
    installed = NO_ENGINE;
    try { return fn(); } finally { installed = null; }
}

export function engine(): EngineFacts {
    if (!installed) {
        throw new Error('compiler: no engine installed. Call installEngine(...) first: '
            + 'the compiler has no component layouts, resources or ABI of its own.');
    }
    return installed;
}
