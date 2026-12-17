// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    runtime.test.ts — the language runtime as C files (runtime/*.h): the embedded copy the compiler
 *          writes from is the files as they are, and each header a module can get, with every part it may
 *          hold, compiles on its own with no warning, natively and on the engine's heap.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CFLAGS, compilerFlags, findHostCC, moduleHeader, proveHostCC } from '../src/index';
import { HOLE_HI, HOLE_LO } from '../src/runtime';
import { fixtureEngine } from './fixtureEngine';
// @ts-expect-error a plain script, without types
import { generated } from '../tools/embed-runtime.mjs';

describe('the runtime C files', () => {
    it('are what src/runtime.generated.ts holds (node tools/embed-runtime.mjs rewrites it)', () => {
        const now = readFileSync(resolve('src/runtime.generated.ts'), 'utf8').replace(/\r\n/g, '\n');
        expect(now === (generated() as string), 'src/runtime.generated.ts is stale: run node tools/embed-runtime.mjs').toBe(true);
    });

    it('mark a hole with the bits the wrapper writes', () => {
        const list = readFileSync(resolve('runtime/list.h'), 'utf8');
        expect(Number(/#define ES_HOLE_HI (0x[0-9a-f]+)u/.exec(list)?.[1])).toBe(HOLE_HI);
        expect(Number(/#define ES_HOLE_LO (0x[0-9a-f]+)u/.exec(list)?.[1])).toBe(HOLE_LO);
    });
});

/** Every header a module can get: no counted values, each kind on its own, and all of them, with and without trigonometry. */
const HEADERS: readonly [string, string][] = [
    ['math only', moduleHeader(null)],
    ['exact trigonometry', moduleHeader(fixtureEngine.exact.coefficients)],
    ['strings', moduleHeader(null, { strings: true })],
    ['arrays of numbers', moduleHeader(null, { lists: true })],
    ['objects', moduleHeader(null, { objects: true })],
    ['arrays of objects', moduleHeader(null, { objects: true, objectLists: true })],
    ['arrays of strings', moduleHeader(null, { strings: true, stringLists: true })],
    ['everything', moduleHeader(fixtureEngine.exact.coefficients,
        { strings: true, lists: true, objects: true, objectLists: true, stringLists: true })],
];

/**
 * How each is built: as a module for a host to load, counting what is alive (the differentials), and on the
 * engine's heap. That is a wasm build's, whose imports name their wasm module in attributes a host compiler
 * ignores: the one warning let through, the rest of that C checked as the others are.
 */
const MODES: readonly [string, readonly string[]][] = [
    ['native', []],
    ['counting', ['-DES_REF_COUNT']],
    ['engine heap', ['-DES_ENGINE_HEAP', '-Wno-attributes']],
];

describe('each runtime header compiles on its own, with no warning', () => {
    proveHostCC('runtime');
    const cc = findHostCC();
    const dir = mkdtempSync(join(tmpdir(), 'estella-runtime-'));
    for (const [name, header] of HEADERS) {
        for (const [mode, defines] of MODES) {
            it.skipIf(!cc)(`${name}, ${mode}`, () => {
                const src = join(dir, `${name.replace(/\W+/g, '-')}-${mode.replace(/\W+/g, '-')}.c`);
                writeFileSync(src, `${header}\n`);
                const out = spawnSync(cc!, [...CFLAGS, ...compilerFlags(cc!), ...defines,
                    '-Wall', '-Wextra', '-Werror', '-c', '-o', `${src}.o`, src], { encoding: 'utf8' });
                expect(out.status, `${out.stdout}${out.stderr}`).toBe(0);
            });
        }
    }
});
