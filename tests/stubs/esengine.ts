// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    esengine.ts
 * @brief   Enough of the SDK for an example system file to be imported and run.
 *
 * @details The differential needs both sides reading one source, so the oracle
 *          has to be the real move.ts rather than a copy living in a test.
 */
export interface StubSystem {
    readonly name: string;
    readonly params: readonly unknown[];
    readonly fn: (...args: any[]) => void;
}

export const Transform = { _name: 'Transform' };
export const Time = { _name: 'Time' };

export function defineComponent(name: string, defaults: Record<string, unknown>): unknown {
    return { _name: name, defaults };
}
export function defineTag(name: string): unknown {
    return { _name: name, defaults: {} };
}
export interface StubQuery {
    readonly kind: 'query';
    readonly args: readonly unknown[];
    without(...components: unknown[]): StubQuery;
    with(...components: unknown[]): StubQuery;
}
export function Query(...args: unknown[]): StubQuery {
    const query: StubQuery = { kind: 'query', args, without: () => query, with: () => query };
    return query;
}
export function Mut(comp: unknown): unknown {
    return { kind: 'mut', comp };
}
export function Res(resource: unknown): unknown {
    return { kind: 'res', resource };
}
export function GetWorld(): unknown {
    return { kind: 'world' };
}
export function Commands(): unknown {
    return { kind: 'commands' };
}
export function ResMut(resource: unknown): unknown {
    return { kind: 'resmut', resource };
}
export const Input = { _name: 'Input' };
/** An engine component kept in script storage; its shape comes from the engine, not from here. */
export const FixtureVitals = { _name: 'FixtureVitals' };
/** An engine resource kept in script; its fields come from the engine. */
export const FixtureOverlay = { _name: 'FixtureOverlay' };
/** A service resource: something a system calls rather than reads. */
export const FixtureTweens = { _name: 'FixtureTweens' };
/** A namespace of engine setters, recording what it was asked. */
export const FixtureMaterial = {
    made: [] as unknown[][],
    setUniform(material: number, name: string, value: number): void { FixtureMaterial.made.push(['setUniform', material, name, value]); },
    setCull(material: number, cull: number): void { FixtureMaterial.made.push(['setCull', material, cull]); },
    release(material: number): void { FixtureMaterial.made.push(['release', material]); },
};
import { engine } from '../../src/engine';
/** The installed engine's trig, so a fixture's oracle is the engine's own answer. */
export const exact = {
    sin: (x: number): number => engine().exact.sin(x),
    cos: (x: number): number => engine().exact.cos(x),
};
export function defineEvent<T>(name: string, payload?: T & object): { _name: string } {
    void (undefined as T | undefined);
    void payload;
    return { _name: name };
}
export function EventWriter(event: unknown): unknown {
    return { kind: 'event_writer', event };
}
export function EventReader(event: unknown): unknown {
    return { kind: 'event_reader', event };
}
export const Sprite = { _name: 'Sprite' };
export const Camera = { _name: 'Camera' };
export function defineSystem(
    params: readonly unknown[],
    fn: (...args: any[]) => void,
    opts?: { name?: string },
): StubSystem {
    return { name: opts?.name ?? '<anonymous>', params, fn };
}
export function addSystemToSchedule(): void { /* the example's main.ts calls this */ }
export function addStartupSystem(): void { /* likewise */ }
export const Schedule = { Update: 'Update' } as const;
