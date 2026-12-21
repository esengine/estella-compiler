// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    weak.test.ts — WeakMaps and WeakSets in the language layer: fixtures/weak.ts run through
 *          a sequence of calls three ways, each call seeing what the ones before it left, nothing left alive.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CFLAGS, compilerFlags, emitModuleC, findHostCC, lowerModule, uninstallEngine, verifyFn } from '../src/index';
import { differential, type Native } from './differential';
import * as source from './fixtures/weak';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/weak.ts');

describe('WeakMaps and WeakSets', () => {
    const lowered = lowerModule([FIXTURE]);

    it('every function lowers', () => {
        expect(lowered.diagnostics.map((d) => d.message)).toEqual([]);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('answers as TypeScript does, three ways, and leaks nothing', () => {
        const r = differential(lowered, source as unknown as Native, lowered.exports, { calls: 200, seed: 79, interleave: true });
        expect(r.build).toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 5)).toEqual([]);
        expect(r.compiled.slice(0, 5)).toEqual([]);
    });

    it('lets go of what is kept for an object as the object is let go of', () => {
        const file = join(mkdtempSync(join(tmpdir(), 'estella-weak-')), 'module.ts');
        writeFileSync(file, 'interface P { x: number }\ninterface I { tags: string[] }\nconst infos = new WeakMap<P, I>();\n'
            + 'export function once(n: number): number { const p: P = { x: n }; infos.set(p, { tags: [`t${n}`] }); return infos.get(p)!.tags.length; }\n'
            // Two that hold each other, found by the cycle collector.
            + 'interface R { next: R | null; tag: string }\nconst rings = new WeakMap<R, I>();\n'
            + 'export function ring(n: number): number { const a: R = { next: null, tag: `a${n}` }; a.next = a; rings.set(a, { tags: [`r${n}`] }); return rings.has(a.next) ? 1 : 0; }\n');
        const own = lowerModule([file]);
        expect(own.diagnostics.map((d) => d.message)).toEqual([]);
        const c = emitModuleC(own.fns, own.exports, own.structs);
        const dir = mkdtempSync(join(tmpdir(), 'estella-weak-c-'));
        writeFileSync(join(dir, 'estella_lang.h'), c.header);
        writeFileSync(join(dir, 'main.c'), `${c.source}\n#include <stdio.h>\nint main(void) { double t = 0.0; int i; for (i = 0; i < 1000; i++) t += once((double)i) + ring((double)i); es_module_collect(); printf("%d %ld", (int)t, es_ref_live); return 0; }\n`);
        const cc = findHostCC()!;
        const built = spawnSync(cc, [...CFLAGS, ...compilerFlags(cc), '-DES_REF_COUNT', '-o', join(dir, 'main.exe'), 'main.c', '-lm'], { cwd: dir, encoding: 'utf8' });
        expect(built.stderr).toBe('');
        const [sum, live] = spawnSync(join(dir, 'main.exe'), [], { encoding: 'utf8' }).stdout.split(' ').map(Number);
        expect(sum).toBe(2000);
        // The two WeakMaps and the module's own few.
        expect(live).toBeLessThan(8);
    });
});
