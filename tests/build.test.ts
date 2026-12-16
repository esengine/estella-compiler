// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    build.test.ts — build() and `estella-compile`: the C target builds
 *          clean, and the wasm target's wrapper is the module — every export,
 *          compiled or left to JS, answers as the TypeScript does, bit for bit,
 *          and a call whose arrays share a buffer runs the JS one.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
    CFLAGS, build, compilerFlags, findEmcc, findHostCC, lowerModule, uninstallEngine, type FnArg,
} from '../src/index';
import { main } from '../src/cli';
import { codec, isArray, type Native } from './differential';
import * as source from './fixtures/functions';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/functions.ts');
const NATIVE = source as unknown as Native;
const EMCC = findEmcc();

describe('build', () => {
    it('writes C a C compiler takes without a warning', () => {
        const out = mkdtempSync(join(tmpdir(), 'estella-build-c-'));
        const report = build({ files: [FIXTURE], out, target: 'c' });
        expect(report.compiled).toContain('lerp');
        expect(report.kept.map((k) => k.name)).toContain('label');
        for (const f of ['functions.c', 'functions.h', 'estella_lang.h']) expect(existsSync(join(out, f)), f).toBe(true);
        expect(readFileSync(join(out, 'functions.h'), 'utf8')).toMatch(/ES_EXPORT double lerp\(double/);
        const cc = findHostCC()!;
        const built = spawnSync(cc, [...CFLAGS, ...compilerFlags(cc), '-Wall', '-Wextra', '-c', '-o', join(out, 'f.o'), join(out, 'functions.c')], { encoding: 'utf8', cwd: out });
        expect(built.status, built.stderr).toBe(0);
        expect(built.stderr.trim()).toBe('');
    });

    it('runs from the command line', () => {
        const out = mkdtempSync(join(tmpdir(), 'estella-build-cli-'));
        const lines: string[] = [];
        expect(main([FIXTURE, '--out', out, '--target', 'c'], (l) => lines.push(l))).toBe(0);
        expect(lines[0]).toMatch(/^functions \(c\): \d+ compiled, \d+ left to JS$/);
        expect(lines.some((l) => /JS {8}label: /.test(l))).toBe(true);
        expect(main(['--target', 'nope'], (l) => lines.push(l))).toBe(2);
    });

    it.skipIf(!EMCC)('makes a wasm module behind a wrapper that answers as the TypeScript does', async () => {
        const out = mkdtempSync(join(tmpdir(), 'estella-build-wasm-'));
        const report = build({ files: [FIXTURE], out, target: 'wasm' });
        expect(report.compiled).toContain('sum');
        // Objects stay JS behind the wrapper; the C target compiles them.
        expect(report.kept.map((k) => k.name)).toEqual(expect.arrayContaining(['add', 'label']));
        const wrapped = (await import(pathToFileURL(join(out, 'functions.js')).href)) as Native;
        const lowered = lowerModule([FIXTURE]);
        const { tuples, decode, encode } = codec(lowered, { calls: 60, seed: 41 });
        const copy = (args: readonly FnArg[]): FnArg[] => args.map((a) => (isArray(a) ? a.slice() : typeof a === 'object' ? structuredClone(a) : a));
        const wrong: string[] = [];
        for (const name of [...lowered.exports]) {
            const f = lowered.fns.get(name)!;
            for (const args of tuples(f.params.map((p) => p.type))) {
                const a = copy(args);
                const b = copy(args);
                const want = decode(NATIVE[name]!(...a), a);
                const got = decode(wrapped[name]!(...b), b);
                if (got !== want) wrong.push(`${name}(${encode(args)}) = ${want}, wrapper gave ${got}`);
            }
        }
        expect(wrong.slice(0, 5)).toEqual([]);
        // Two views of one buffer: copied apart they would not share; the JS one runs.
        const buf = new Float64Array(9).map((_, i) => i - 4);
        const viaWrapper = buf.slice();
        const want = NATIVE['blendInto']!(buf.subarray(1), buf.subarray(0, 8), new Float32Array(8).fill(0.5), 0.25);
        const got = wrapped['blendInto']!(viaWrapper.subarray(1), viaWrapper.subarray(0, 8), new Float32Array(8).fill(0.5), 0.25);
        expect([got, [...viaWrapper]]).toEqual([want, [...buf]]);
        // A plain array where a typed one was compiled for: the JS one runs.
        expect(wrapped['sum']!([1, 2, 3] as unknown as FnArg)).toBe(NATIVE['sum']!([1, 2, 3] as unknown as FnArg));
        expect(existsSync(join(out, 'functions.d.ts'))).toBe(true);
        // Strings cross by code unit, lone surrogates and all.
        const textOut = mkdtempSync(join(tmpdir(), 'estella-build-text-'));
        const textFile = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/text.ts');
        const textReport = build({ files: [textFile], out: textOut, target: 'wasm' });
        expect(textReport.compiled).toContain('greet');
        const text = (await import(pathToFileURL(join(textOut, 'text.js')).href)) as Native;
        const textNative = (await import(pathToFileURL(textFile).href)) as Native;
        for (const [name, args] of [['greet', ['\uD800世界😀', 3]], ['pieces', ['héllo😀\uDC00', -3, 5]], ['joinUp', [25, ', ']],
            ['fromCodes', [0xd83d, 0xde00, 70000]], ['show', [1e21]], ['nested', ['ab', 4]]] as const) {
            expect(text[name]!(...(args as unknown as FnArg[])), name).toBe(textNative[name]!(...(args as unknown as FnArg[])));
        }
        // Arrays cross with their holes and keys, back into the caller's own array; the same one handed back is that array.
        const listFile = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/lists.ts');
        const listOut = mkdtempSync(join(tmpdir(), 'estella-build-lists-'));
        const listReport = build({ files: [listFile], out: listOut, target: 'wasm' });
        expect(listReport.compiled).toEqual(expect.arrayContaining(['holes', 'keys', 'shared', 'squares']));
        const lists = (await import(pathToFileURL(join(listOut, 'lists.js')).href)) as Record<string, (...a: unknown[]) => unknown>;
        const listNative = (await import(pathToFileURL(listFile).href)) as Record<string, (...a: unknown[]) => unknown>;
        const view = (v: unknown): string => (Array.isArray(v)
            ? JSON.stringify([Array.from({ length: v.length }, (_, i) => (i in v ? v[i] : 'hole')), Object.keys(v).filter((k) => !/^\d+$/.test(k)).map((k) => [k, (v as unknown as Record<string, number>)[k]])])
            : JSON.stringify(v));
        const holey = (): number[] => { const a = [1, 2, 3, 4]; delete a[1]; return a; };
        for (const [name, make] of [['holes', () => [holey(), 13]], ['keys', () => [holey(), -3]], ['shared', () => [[5, 6]]],
            ['squares', () => [6]], ['bump', () => [[1, 2, 3, 4], 7]], ['search', () => [[1, NaN, 2], NaN, 1]], ['filled', () => [9, 2, 1, -2]]] as const) {
            const a = make() as unknown[], b = make() as unknown[];
            const got = lists[name]!(...a), want = listNative[name]!(...b);
            expect(view(got), name).toBe(view(want));
            expect(a.map(view).join(' '), `${name}: its arguments after`).toBe(b.map(view).join(' '));
            // An array handed back is the caller's array, not a copy of it.
            if (Array.isArray(want) && want === b[0]) expect(got, name).toBe(a[0]);
        }
        // An array with a key that is no index, or an element that is no number, runs as JS.
        const odd = Object.assign([1, 2], { tag: 3 });
        expect(lists.sum!(odd)).toBe(3);
        expect(lists.sum!([1, 'x' as unknown as number])).toBe(listNative.sum!([1, 'x' as unknown as number]));
        expect(readFileSync(join(out, 'js', 'functions.d.ts'), 'utf8')).toMatch(/export declare function lerp\(a: number, b: number, t: number\): number;/);
    }, 300_000);
});
