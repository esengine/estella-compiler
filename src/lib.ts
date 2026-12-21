// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    lib.ts
 * @brief   The language's own library (lib/text.ts) as the EIR it is kept in, by name.
 */
import type { EirFn } from './eir';
import { LIB } from './lib.generated';

let known: ReadonlyMap<string, { readonly fn: EirFn; readonly calls: readonly string[] }> | null = null;

/** The library's function `name`, after every one it calls. */
export function libFns(name: string): readonly EirFn[] {
    known ??= new Map(LIB.map((text) => {
        const fn = JSON.parse(text) as EirFn;
        return [fn.name, { fn, calls: [...text.matchAll(/"k":"fn","name":"(%lib\.\w+)"/g)].map((m) => m[1]!) }];
    }));
    const out = new Map<string, EirFn>();
    const add = (at: string): void => {
        if (out.has(at)) return;
        const f = known!.get(at)!;
        out.set(at, f.fn);
        f.calls.forEach(add);
    };
    add(`%lib.${name}`);
    return [...out.values()].reverse();
}
