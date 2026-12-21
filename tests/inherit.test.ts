// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    inherit.test.ts — classes that extend others, in the language layer: fixtures/inherit.ts run through
 *          a sequence of calls three ways, each call seeing what the ones before it left, nothing left alive.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lowerModule, uninstallEngine, verifyFn } from '../src/index';
import { differential, type Native } from './differential';
import * as source from './fixtures/inherit';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/inherit.ts');

describe('classes that extend others', () => {
    const lowered = lowerModule([FIXTURE]);

    it('every function lowers', () => {
        expect(lowered.diagnostics.map((d) => d.message)).toEqual([]);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('refuses a tree it cannot hold whole, and an object read before it is made', () => {
        const why = (source: string): string => {
            const file = join(mkdtempSync(join(tmpdir(), 'estella-inherit-')), 'module.ts');
            writeFileSync(file, source);
            return lowerModule([file]).diagnostics.map((d) => d.message).join();
        };
        expect(why('class A extends Array<number> { n = 1; }\nexport function f(): number { const a = new A(); return a ? 1 : 0; }')).toMatch(/extends something that is no class of the module/);
        expect(why('class A { n = 1; }\nclass B<T> extends A { constructor(public t: T) { super(); } }\nexport function f(): number { const b = new B(2); return b ? 1 : 0; }')).toMatch(/is generic and extends another/);
        expect(why('class A { get n(): number { return 1; } }\nclass B extends A { s = 2; }\nclass C extends B { constructor() { super(); this.go(); this.t = 1; } t: number; go(): void {} }\nexport function f(): number { const c = new C(); return c.t; }')).toMatch(/uses its object before 't' has a value/);
        expect(why('class A { m(): number { return 1; } }\nclass B extends A { override m(): number { return /x/.test("x") ? 1 : 2; } }\nexport function f(a: number): number { const x: A = a > 0 ? new A() : new B(); return x.m(); }')).toMatch(/'B.m' cannot be lowered/);
        expect(why('class A { m(): number { return 1; } }\nfunction make(): A { return new (class extends A { override m(): number { return 2; } })(); }\nexport function f(): number { const a = new A(); return a ? 1 : 0; }')).toMatch(/is extended by one that is not at the top of a file/);
    });

    it('answers as TypeScript does, three ways, and leaks nothing', () => {
        const r = differential(lowered, source as unknown as Native, lowered.exports, { calls: 200, seed: 73, interleave: true });
        expect(r.build).toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 5)).toEqual([]);
        expect(r.compiled.slice(0, 5)).toEqual([]);
    });
});
