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
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import {
    CFLAGS, betterInJs, build, compilerFlags, findEmcc, findHostCC, lowerModule, uninstallEngine, type FnArg,
} from '../src/index';
import { main } from '../src/cli';
import { answerOf, codec, copyArgs, isArray, type Native } from './differential';
import * as forms from './fixtures/forms';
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
        const report = build({ files: [FIXTURE], out, target: 'wasm', all: true });
        expect(report.compiled).toContain('sum');
        // Objects cross as what they are, in and out.
        expect(report.compiled).toEqual(expect.arrayContaining(['add', 'length']));
        expect(report.kept.map((k) => k.name)).toEqual(['label']);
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
        const textReport = build({ files: [textFile], out: textOut, target: 'wasm', all: true });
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
        const listReport = build({ files: [listFile], out: listOut, target: 'wasm', all: true });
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

        // Arrays of objects cross with each object once, written back into the caller's objects, and a throw thrown as JS's.
        const objFile = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/objects.ts');
        const objOut = mkdtempSync(join(tmpdir(), 'estella-build-objects-'));
        const objReport = build({ files: [objFile], out: objOut, target: 'wasm', all: true });
        const objLowered = lowerModule([objFile]);
        expect([...objReport.compiled].sort()).toEqual([...objLowered.exports].sort());
        const objs = (await import(pathToFileURL(join(objOut, 'objects.js')).href)) as Native;
        const objNative = (await import(pathToFileURL(objFile).href)) as Native;
        const oc = codec(objLowered, { calls: 80, seed: 9 });
        const objWrong: string[] = [];
        for (const name of objLowered.exports) {
            const f = objLowered.fns.get(name)!;
            for (const args of oc.tuples(f.params.map((p) => p.type))) {
                const a = copyArgs(args);
                const b = copyArgs(args);
                const want = oc.decode(answerOf(() => objNative[name]!(...a)), a, f);
                const got = oc.decode(answerOf(() => objs[name]!(...b)), b, f);
                if (got !== want) objWrong.push(`${name}(${oc.encode(args, f)}) = ${want}, wrapper gave ${got}`);
            }
        }
        expect(objWrong.slice(0, 5)).toEqual([]);
        // undefined and null cross as themselves, in a parameter, a field, an array and an answer.
        const nilFile = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/nil.ts');
        const nilOut = mkdtempSync(join(tmpdir(), 'estella-build-nil-'));
        const nilReport = build({ files: [nilFile], out: nilOut, target: 'wasm', all: true });
        const nilLowered = lowerModule([nilFile]);
        expect([...nilReport.compiled].sort()).toEqual([...nilLowered.exports].sort());
        const nils = (await import(pathToFileURL(join(nilOut, 'nil.js')).href)) as Native;
        const nilNative = (await import(pathToFileURL(nilFile).href)) as Native;
        const nc = codec(nilLowered, { calls: 120, seed: 5 });
        const nilWrong: string[] = [];
        for (const name of nilLowered.exports) {
            const f = nilLowered.fns.get(name)!;
            for (const args of nc.tuples(f.params.map((p) => p.type))) {
                const a = copyArgs(args);
                const b = copyArgs(args);
                const want = nc.decode(answerOf(() => nilNative[name]!(...a)), a, f);
                const got = nc.decode(answerOf(() => nils[name]!(...b)), b, f);
                if (got !== want) nilWrong.push(`${name}(${nc.encode(args, f)}) = ${want}, wrapper gave ${got}`);
            }
        }
        expect(nilWrong.slice(0, 5)).toEqual([]);
        const said = (run: () => unknown): string => { try { run(); return 'no throw'; } catch (e) { return `${(e as Error).name}: ${(e as Error).message}`; } };
        for (const [name, ...args] of [['banged', null], ['banged', undefined], ['bangedSet', null, 3]] as const) {
            const call = (m: unknown): string => said(() => (m as Record<string, (...a: unknown[]) => unknown>)[name]!(...args));
            expect(call(nils), `${name}(${args.join()})`).toBe(call(nilNative));
            expect(call(nils)).toMatch(/^TypeError: Cannot/);
        }
        // An optional field left out is left out of what comes back, and one given undefined is not.
        const spot = (nils as unknown as Record<string, (...a: unknown[]) => object>)['fields']!;
        expect(Object.keys(spot(1))).toEqual(['x', 'next']);
        expect(Object.keys(spot(1, 't')).sort()).toEqual(['next', 'tag', 'x']);
        // A tuple crosses as the array it is, back into the caller's own; one of another length runs as JS.
        const tupleFile = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/tuples.ts');
        const tupleOut = mkdtempSync(join(tmpdir(), 'estella-build-tuples-'));
        const tupleReport = build({ files: [tupleFile], out: tupleOut, target: 'wasm', all: true });
        const tupleLowered = lowerModule([tupleFile]);
        const threes = (await import(pathToFileURL(join(tupleOut, 'tuples.js')).href)) as Native;
        const tupleNative = (await import(pathToFileURL(tupleFile).href)) as Native;
        const tc = codec(tupleLowered, { calls: 60, seed: 8 });
        const tupleWrong: string[] = [];
        // `drift` answers an array a variable may hold, so it is left to JS.
        expect(tupleReport.kept.map((k) => k.name)).toEqual(['drift']);
        for (const name of tupleLowered.exports) {
            const f = tupleLowered.fns.get(name)!;
            for (const args of tc.tuples(f.params.map((p) => p.type))) {
                const a = copyArgs(args), b = copyArgs(args);
                const want = tc.decode(answerOf(() => tupleNative[name]!(...a)), a, f);
                const got = tc.decode(answerOf(() => threes[name]!(...b)), b, f);
                if (got !== want) tupleWrong.push(`${name}(${tc.encode(args, f)}) = ${want}, wrapper gave ${got}`);
            }
        }
        expect(tupleWrong.slice(0, 5)).toEqual([]);
        const three = (threes as unknown as Record<string, (...a: unknown[]) => unknown>);
        expect(three['add']!([1, 2, 3], [4, 5, 6])).toEqual([5, 7, 9]);
        const own = [1, 2, 3];
        expect(three['scale']!(own, 2)).toBe(own);
        expect(three['len']!([1, 2, 3, 4])).toBe((tupleNative as unknown as Record<string, (a: unknown) => unknown>)['len']!([1, 2, 3, 4]));
        // Typed arrays held: copied in once each and back, one made there a new one, a part of one a part of it.
        const bufFile = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/bufs.ts');
        const bufOut = mkdtempSync(join(tmpdir(), 'estella-build-bufs-'));
        const bufReport = build({ files: [bufFile], out: bufOut, target: 'wasm', all: true });
        const bufLowered = lowerModule([bufFile]);
        const bufs = (await import(pathToFileURL(join(bufOut, 'bufs.js')).href)) as Native;
        const bufNative = (await import(pathToFileURL(bufFile).href)) as Native;
        // `store` keeps the caller's own array in a variable, so it and what reaches that variable, or one with it, are JS's.
        expect(bufReport.kept.map((k) => k.name).sort()).toEqual(['lent', 'store', 'stored', 'variablePass', 'viewed']);
        const bc = codec(bufLowered, { calls: 60, seed: 12 });
        const bufWrong: string[] = [];
        for (const name of bufLowered.exports) {
            const f = bufLowered.fns.get(name)!;
            for (const args of bc.tuples(f.params.map((p) => p.type))) {
                const a = copyArgs(args), b = copyArgs(args);
                const want = bc.decode(answerOf(() => bufNative[name]!(...a)), a, f);
                const got = bc.decode(answerOf(() => bufs[name]!(...b)), b, f);
                if (got !== want) bufWrong.push(`${name}(${bc.encode(args, f)}) = ${want}, wrapper gave ${got}`);
            }
        }
        expect(bufWrong.slice(0, 5)).toEqual([]);
        const held = bufs as unknown as Record<string, (...a: unknown[]) => unknown>;
        const bytes = new Uint8ClampedArray(4);
        expect(held['pass']!(bytes)).toBe(bytes);
        const parts = new Float32Array(6);
        const heldNative = bufNative as unknown as Record<string, (...a: unknown[]) => unknown>;
        expect(held['put']!(parts.subarray(1, 5), new Float64Array([1, 2]), 1)).toEqual(heldNative['put']!(new Float32Array(4), new Float64Array([1, 2]), 1));
        expect(() => held['put']!(parts, new Float64Array(9), 0)).toThrow(RangeError);
        // One of several types crosses as what it is; an object of a union as the type it is of, with that one's fields.
        const unionFile = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/unions.ts');
        const unionOut = mkdtempSync(join(tmpdir(), 'estella-build-unions-'));
        const unionReport = build({ files: [unionFile], out: unionOut, target: 'wasm', all: true });
        const unionLowered = lowerModule([unionFile]);
        const unions = (await import(pathToFileURL(join(unionOut, 'unions.js')).href)) as Native;
        const unionNative = (await import(pathToFileURL(unionFile).href)) as Native;
        expect(unionReport.kept.map((k) => k.name)).toEqual([]);
        const uc = codec(unionLowered, { calls: 60, seed: 14 });
        const unionWrong: string[] = [];
        for (const name of unionLowered.exports) {
            const f = unionLowered.fns.get(name)!;
            for (const args of uc.tuples(f.params.map((p) => p.type))) {
                const a = copyArgs(args), b = copyArgs(args);
                const want = uc.decode(answerOf(() => unionNative[name]!(...a)), a, f);
                const got = uc.decode(answerOf(() => unions[name]!(...b)), b, f);
                if (got !== want) unionWrong.push(`${name}(${uc.encode(args, f)}) = ${want}, wrapper gave ${got}`);
            }
        }
        expect(unionWrong.slice(0, 5)).toEqual([]);
        const several = unions as unknown as Record<string, (...a: unknown[]) => unknown>;
        expect(several['answered']!({ kind: 'circle', r: 4 })).toEqual({ kind: 'box', w: 4, h: 1, tags: [] });
        const own2 = { kind: 'box', w: 1, h: 1, tags: ['x'] };
        expect(several['answered']!(own2)).toBe(own2);
        // A table crosses as a plain object, with the entries it has after the call in the order JS would list them.
        const tableFile = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/tables.ts');
        const tableOut = mkdtempSync(join(tmpdir(), 'estella-build-tables-'));
        const tableReport = build({ files: [tableFile], out: tableOut, target: 'wasm', all: true });
        const tableLowered = lowerModule([tableFile]);
        const tables = (await import(pathToFileURL(join(tableOut, 'tables.js')).href)) as Native;
        const tableNative = (await import(pathToFileURL(tableFile).href)) as Native;
        expect(tableReport.kept.map((k) => k.name)).toEqual([]);
        const tabc = codec(tableLowered, { calls: 60, seed: 15 });
        const tableWrong: string[] = [];
        for (const name of tableLowered.exports) {
            const f = tableLowered.fns.get(name)!;
            for (const args of tabc.tuples(f.params.map((p) => p.type))) {
                const a = copyArgs(args), b = copyArgs(args);
                const want = tabc.decode(answerOf(() => tableNative[name]!(...a)), a, f);
                const got = tabc.decode(answerOf(() => tables[name]!(...b)), b, f);
                if (got !== want) tableWrong.push(`${name}(${tabc.encode(args, f)}) = ${want}, wrapper gave ${got}`);
            }
        }
        expect(tableWrong.slice(0, 5)).toEqual([]);
        const own3 = { a: 1, b: 2, c: 3 };
        (tables as unknown as Record<string, (...a: unknown[]) => unknown>)['given']!(own3, 'z');
        expect(Object.entries(own3)).toEqual([['b', 2], ['c', 3], ['z', 1], ['n', 2]]);
        // Collections of anything cross as what they are, one held twice still one.
        const nestedFile = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/nested.ts');
        const nestedOut = mkdtempSync(join(tmpdir(), 'estella-build-nested-'));
        const nestedReport = build({ files: [nestedFile], out: nestedOut, target: 'wasm', all: true });
        const nestedLowered = lowerModule([nestedFile]);
        const nested = (await import(pathToFileURL(join(nestedOut, 'nested.js')).href)) as Native;
        const nestedNative = (await import(pathToFileURL(nestedFile).href)) as Native;
        expect(nestedReport.kept.map((k) => k.name)).toEqual([]);
        const nestc = codec(nestedLowered, { calls: 60, seed: 16 });
        const nestedWrong: string[] = [];
        for (const name of nestedLowered.exports) {
            const f = nestedLowered.fns.get(name)!;
            for (const args of nestc.tuples(f.params.map((p) => p.type))) {
                const a = copyArgs(args), b = copyArgs(args);
                const want = nestc.decode(answerOf(() => nestedNative[name]!(...a)), a, f);
                const got = nestc.decode(answerOf(() => nested[name]!(...b)), b, f);
                if (got !== want) nestedWrong.push(`${name}(${nestc.encode(args, f)}) = ${want}, wrapper gave ${got}`);
            }
        }
        expect(nestedWrong.slice(0, 5)).toEqual([]);
        const row = [1], rows = [row, row];
        (nested as unknown as Record<string, (...a: unknown[]) => unknown>)['given']!(rows, 1);
        expect(rows).toEqual([[1, 1], [1, 1], [1]]);
        expect(rows[0]).toBe(row);
        expect(rows[1]).toBe(row);
        // A value of any type crosses where it is a number, a string, a boolean or nothing; given another, JS runs.
        const unknownsFile = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/unknowns.ts');
        const unknownsOut = mkdtempSync(join(tmpdir(), 'estella-build-unknowns-'));
        const unknownsReport = build({ files: [unknownsFile], out: unknownsOut, target: 'wasm', all: true });
        const unknownsLowered = lowerModule([unknownsFile]);
        const unknowns = (await import(pathToFileURL(join(unknownsOut, 'unknowns.js')).href)) as Native;
        const unknownsNative = (await import(pathToFileURL(unknownsFile).href)) as Native;
        expect(unknownsReport.kept.map((k) => k.name)).toEqual([]);
        const unkc = codec(unknownsLowered, { calls: 60, seed: 17 });
        const unknownsWrong: string[] = [];
        for (const name of unknownsLowered.exports) {
            const f = unknownsLowered.fns.get(name)!;
            for (const args of unkc.tuples(f.params.map((p) => p.type))) {
                const a = copyArgs(args), b = copyArgs(args);
                const want = unkc.decode(answerOf(() => unknownsNative[name]!(...a)), a, f);
                const got = unkc.decode(answerOf(() => unknowns[name]!(...b)), b, f);
                if (got !== want) unknownsWrong.push(`${name}(${unkc.encode(args, f)}) = ${want}, wrapper gave ${got}`);
            }
        }
        expect(unknownsWrong.slice(0, 5)).toEqual([]);
        const anything = unknowns as unknown as Record<string, (...a: unknown[]) => unknown>;
        expect([{ x: 1 }, [1], () => 1, new Map(), 5, 'ab', null].map((v) => anything['words']!(v))).toEqual(['object', 'array', 'fn', 'object', 'n6', 's2ab', 'null']);
        const one = {};
        expect([anything['sames']!(one, one), anything['sames']!(one, {}), anything['sames']!('a', 'a')]).toEqual([true, false, true]);
        // What the module throws of its own reaches JS as what it is.
        const errorsFile = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/errors.ts');
        const errorsOut = mkdtempSync(join(tmpdir(), 'estella-build-errors-'));
        const errorsReport = build({ files: [errorsFile], out: errorsOut, target: 'wasm', all: true });
        const errorsLowered = lowerModule([errorsFile]);
        const errors = (await import(pathToFileURL(join(errorsOut, 'errors.js')).href)) as Native;
        const errorsNative = (await import(pathToFileURL(errorsFile).href)) as Native;
        expect(errorsReport.kept.map((k) => k.name)).toEqual([]);
        const errc = codec(errorsLowered, { calls: 60, seed: 17 });
        const errorsWrong: string[] = [];
        for (const name of errorsLowered.exports) {
            const f = errorsLowered.fns.get(name)!;
            for (const args of errc.tuples(f.params.map((p) => p.type))) {
                const a = copyArgs(args), b = copyArgs(args);
                const want = errc.decode(answerOf(() => errorsNative[name]!(...a)), a, f);
                const got = errc.decode(answerOf(() => errors[name]!(...b)), b, f);
                if (got !== want) errorsWrong.push(`${name}(${errc.encode(args, f)}) = ${want}, wrapper gave ${got}`);
            }
        }
        expect(errorsWrong.slice(0, 5)).toEqual([]);
        const throwing = (n: number): unknown => { try { return (errors as unknown as Record<string, (n: number) => unknown>)['plain']!(n); } catch (e) { return e; } };
        expect(throwing(-3)).toBeInstanceOf(RangeError);
        expect((throwing(-3) as Error).message).toBe('negative: -3');
        expect([throwing(200), throwing(7), throwing(4)]).toEqual(['too big', 7, 3]);
        expect(() => (errors as unknown as Record<string, (n: number) => unknown>)['custom']!(5)).toThrow(expect.objectContaining({ name: 'Coded', message: 'code 5' }));
        // One of a class of the module's own is of that class, with its fields.
        const inheritFile = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/inherit.ts');
        const inheritOut = mkdtempSync(join(tmpdir(), 'estella-build-inherit-'));
        expect(build({ files: [inheritFile], out: inheritOut, target: 'wasm', all: true }).kept.map((k) => k.name)).toEqual([]);
        const inherit = (await import(pathToFileURL(join(inheritOut, 'inherit.js')).href)) as Record<string, (...a: unknown[]) => unknown> & { Coded: new (n: number) => Error };
        const failing = (...a: unknown[]): unknown => { try { return inherit['thrown']!(...a); } catch (e) { return e; } };
        const coded = failing(20, 'words') as Error & { code: number; twice: number };
        expect(coded).toBeInstanceOf(inherit.Coded);
        expect([coded.name, coded.message, coded.code, coded.twice]).toEqual(['Coded', 'words', 20, 40]);
        expect(failing(7, '')).toBeInstanceOf(RangeError);
        expect(failing(3, '')).toBe(3);
        expect(inherit['described']!(1)).toMatch(/^box:shape:/);
        // A module's variables and classes, call after call, each seeing what the ones before it left.
        const classFile = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/classes.ts');
        const classOut = mkdtempSync(join(tmpdir(), 'estella-build-classes-'));
        const classReport = build({ files: [classFile], out: classOut, target: 'wasm', all: true });
        const classLowered = lowerModule([classFile]);
        expect([...classReport.compiled].sort()).toEqual([...classLowered.exports].sort());
        const classes = (await import(pathToFileURL(join(classOut, 'classes.js')).href)) as Native;
        const classNative = (await import(pathToFileURL(classFile).href)) as Native;
        const cc = codec(classLowered, { calls: 40, seed: 3 });
        const draws = classLowered.exports.map((name) => ({ f: classLowered.fns.get(name)!, args: [...cc.tuples(classLowered.fns.get(name)!.params.map((p) => p.type))] }));
        const classWrong: string[] = [];
        for (let k = 0; k < 40; k++) {
            for (const { f, args } of draws) {
                if (!args[k]) continue;
                const a = copyArgs(args[k]!), b = copyArgs(args[k]!);
                const want = cc.decode(answerOf(() => classNative[f.name]!(...a)), a, f);
                const got = cc.decode(answerOf(() => classes[f.name]!(...b)), b, f);
                if (got !== want) classWrong.push(`${f.name}(${cc.encode(args[k]!, f)}) = ${want}, wrapper gave ${got}`);
            }
        }
        expect(classWrong.slice(0, 5)).toEqual([]);
        // One function that reaches a variable and stays JS keeps every other that does; what reaches none compiles.
        const partFile = join(classOut, 'part.ts');
        writeFileSync(partFile, 'let n = 0;\nexport let open = 1;\nexport function up(): number { return ++n; }\nexport function odd(): unknown { n = 0; return /x/; }\n'
            + 'export function openUp(): number { return ++open; }\nlet own = 5;\nexport function mine(): number { return ++own; }\nexport function pure(x: number): number { return x + 1; }\nconst xs = [1];\nexport function whole(): number[] { return xs; }\n');
        const part = build({ files: [partFile], out: join(classOut, 'part'), target: 'wasm', all: true });
        expect([...part.compiled].sort()).toEqual(['mine', 'pure']);
        expect(part.kept.find((x) => x.name === 'up')?.why).toMatch(/module variable 'n'/);
        // The object handed back is the caller's own; one made in C is a new JS object, the same one wherever it is.
        const pts = [{ x: 1, y: 2 }, { x: 5, y: 0 }];
        expect(objs.best!(pts)).toBe(pts[1]);
        const made = objs.made!(3) as unknown as { x: number }[];
        expect(made.map((p) => p.x)).toEqual([0, 1, 2]);
        expect(() => objs.first!([])).not.toThrow();
        expect(() => objs.late!([], { x: 1, y: 1 })).toThrow(TypeError);
        // An object with a field more than its shape, or an array holding something else, runs as JS.
        const extra = [{ x: 1, y: 2, z: 3 }];
        expect(objs.sumX!(extra as unknown as FnArg)).toBe(1);
        expect(objs.sumX!([{ x: 1, y: 2 }, 7] as unknown as FnArg)).toBe(objNative.sumX!([{ x: 1, y: 2 }, 7] as unknown as FnArg));

        // Arrays of strings: undefined crosses as itself, back out of an element or a return.
        const wordFile = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/words.ts');
        const wordOut = mkdtempSync(join(tmpdir(), 'estella-build-words-'));
        const wordReport = build({ files: [wordFile], out: wordOut, target: 'wasm', all: true });
        const wordLowered = lowerModule([wordFile]);
        expect([...wordReport.compiled].sort()).toEqual([...wordLowered.exports].sort());
        const words = (await import(pathToFileURL(join(wordOut, 'words.js')).href)) as Native;
        const wordNative = (await import(pathToFileURL(wordFile).href)) as Native;
        const wc = codec(wordLowered, { calls: 80, seed: 13 });
        const wordWrong: string[] = [];
        for (const name of wordLowered.exports) {
            const f = wordLowered.fns.get(name)!;
            for (const args of wc.tuples(f.params.map((p) => p.type))) {
                const a = copyArgs(args);
                const b = copyArgs(args);
                const want = wc.decode(answerOf(() => wordNative[name]!(...a)), a, f);
                const got = wc.decode(answerOf(() => words[name]!(...b)), b, f);
                if (got !== want) wordWrong.push(`${name}(${wc.encode(args, f)}) = ${want}, wrapper gave ${got}`);
            }
        }
        expect(wordWrong.slice(0, 5)).toEqual([]);
        expect(words.first!([] as unknown as FnArg)).toBeUndefined();
    }, 300_000);
});

it.skipIf(!findEmcc())('turns numbers into integers in wasm as JavaScript does, and picks the least and most', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'estella-wasm-ints-'));
    const file = join(dir, 'ints.ts');
    writeFileSync(file, 'export function low(x: number): number { return x | 0; }\nexport function word(x: number): number { return x >>> 0; }\n'
        + 'export function least(a: number, b: number): number { return Math.min(a, b); }\nexport function most(a: number, b: number): number { return Math.max(a, b); }\n');
    const report = build({ files: [file], out: join(dir, 'out'), target: 'wasm', all: true });
    expect(report.kept).toEqual([]);
    const m = await import(pathToFileURL(join(dir, 'out', `${report.name}.js`)).href) as Record<string, (...x: number[]) => number>;
    const ends = [0, 0.5, 1, 2 ** 31, 2 ** 32, 2 ** 51, 2 ** 52, 2 ** 53, 2 ** 63, 2 ** 64, 2 ** 84, 1e300, Infinity, NaN];
    const xs = ends.flatMap((e) => [e, e - 1, e + 1, e - 0.5, e + 0.5, e * (1 + 2 ** -52), e * 1.7]).flatMap((x) => [x, -x]);
    for (const x of xs) expect([m.low!(x), m.word!(x)], String(x)).toEqual([x | 0, x >>> 0]);
    for (const a of [0, -0, 1, -1, NaN, Infinity, -Infinity]) for (const b of [0, -0, 2, NaN, -Infinity]) {
        expect([m.least!(a, b), m.most!(a, b)], `${a} ${b}`).toEqual([Math.min(a, b), Math.max(a, b)]);
    }
}, 120_000);

it.skipIf(!findEmcc())('copies back a typed array wherever it may have been written, and only there', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'estella-wasm-back-'));
    const file = join(dir, 'back.ts');
    writeFileSync(file, `
interface Held { xs: Float32Array }
function same(xs: Float32Array): Float32Array { return xs; }
function put(xs: Float32Array, v: number): void { xs[1] = v; }
export function reads(xs: Float32Array): number { let s = 0; for (let i = 0; i < xs.length; i++) s += xs[i]!; return s; }
export function gives(xs: Float32Array): Float32Array { return xs; }
export function writes(xs: Float32Array): void { xs[0] = 7; }
export function through(xs: Float32Array): void { put(xs, 8); }
export function returned(xs: Float32Array): void { const ys = same(xs); ys[2] = 9; }
export function aliased(xs: Float32Array): void { const ys = xs; ys[0] = 3; }
export function viewed(xs: Float32Array): void { const ys = xs.subarray(1); ys[0] = 4; }
export function twice(h: Held, xs: Float32Array): number { h.xs[0] = 5; return xs[0]!; }
export function other(xs: Float32Array, h: Held): number { h.xs[0] = 6; return xs[0]!; }
`);
    const report = build({ files: [file], out: join(dir, 'out'), target: 'wasm', all: true });
    expect(report.kept).toEqual([]);
    const js = readFileSync(join(dir, 'out', `${report.name}.js`), 'utf8');
    const text = (name: string): string => { const at = js.indexOf(`export function ${name}(`); return js.slice(at, js.indexOf('\n}\n', at)); };
    expect(text('reads')).not.toContain('__estella_leave');
    const m = await import(pathToFileURL(join(dir, 'out', `${report.name}.js`)).href) as Record<string, (...x: unknown[]) => unknown>;
    const made = (): Float32Array => Float32Array.of(1, 2, 3);
    const after = (name: string): number[] => { const xs = made(); m[name]!(xs); return [...xs]; };
    expect(m.reads!(made())).toBe(6);
    const one = made();
    expect(m.gives!(one)).toBe(one);
    expect(['reads', 'writes', 'through', 'returned', 'aliased', 'viewed'].map(after)).toEqual([[1, 2, 3], [7, 2, 3], [1, 8, 3], [1, 2, 9], [3, 2, 3], [1, 4, 3]]);
    // One array handed over two ways, one of which writes it.
    const [a, b] = [made(), made()];
    expect([m.twice!({ xs: a }, a), a[0], m.other!(b, { xs: b }), b[0]]).toEqual([5, 5, 6, 6]);
}, 120_000);

it.skipIf(!findEmcc())('hands strings over and back unit for unit, long and short, whatever is in them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'estella-wasm-text-'));
    const file = join(dir, 'text.ts');
    writeFileSync(file, `
export function echo(s: string): string { return s; }
export function twice(s: string): string { s += s; return s; }
export function sum(s: string): number { let t = s.length; for (let i = 0; i < s.length; i++) t = (t * 31 + s.charCodeAt(i)) % 65521; return t; }
export function count(s: string): number { let t = 0; for (let i = 0; i < s.length; i++) if (s[i] === 'a') t++; return t; }
export function maybe(s: string | undefined | null): string | undefined | null { return s; }
export function text(x: number): string { return \`\${x}\`; }
`);
    const report = build({ files: [file], out: join(dir, 'out'), target: 'wasm', all: true });
    expect(report.kept).toEqual([]);
    const m = await import(pathToFileURL(join(dir, 'out', `${report.name}.js`)).href) as Record<string, (...x: unknown[]) => unknown>;
    const js = { sum: (s: string): number => { let t = s.length; for (let i = 0; i < s.length; i++) t = (t * 31 + s.charCodeAt(i)) % 65521; return t; } };
    const pieces = ['a', 'plain text ', '\u4e2d\u6587\u5b57', '\ud83d\ude00', '\ud800', '\udc00x', '\ufeff', '\0', '\u00e9', '\u007f\u0080'];
    const all: string[] = ['', ...pieces, ...pieces.map((p) => p + 'tail'.repeat(20))];
    // One unit that is no ASCII at the start, the middle or the end of a long run of it.
    for (const n of [1, 2, 3, 4, 15, 16, 17, 31, 32, 33, 34, 35, 47, 48, 49, 63, 4095, 4096, 4097, 70000]) {
        const run = 'abcdefg 0123'.repeat(Math.ceil(n / 12)).slice(0, n);
        for (const p of pieces) all.push(run, p + run, run + p, run.slice(0, n >> 1) + p + run.slice(n >> 1));
    }
    // Each longer than what the memory had room for before it.
    for (const n of [1, 4, 9]) all.push('x'.repeat(n * 1000000), 'y'.repeat(n * 700000) + '\ud801');
    for (const s of all) {
        expect(m.echo!(s) === s, `echo of ${s.length}`).toBe(true);
        expect(m.twice!(s) === s + s, `twice ${s.length}`).toBe(true);
        if (s.length < 100000) expect([m.sum!(s), m.count!(s)]).toEqual([js.sum(s), s.split('a').length - 1]);
    }
    expect([m.maybe!(undefined), m.maybe!(null), m.maybe!('undefined'), m.maybe!('')]).toEqual([undefined, null, 'undefined', '']);
    for (const x of [0, -0, 0.1, 1e21, 1.5e-7, NaN, -Infinity, 123456.789, 2 ** 53]) expect(m.text!(x)).toBe(String(x));
}, 120_000);

it.skipIf(!findEmcc())('reads back what a call may have written of the objects handed to it, and no more', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'estella-wasm-objects-'));
    const file = join(dir, 'things.ts');
    writeFileSync(file, `
interface Thing { x: number; on: boolean; name: string; next: Thing | null; tags: string[]; spare?: number }
interface Pair { a: Thing; b: Thing; all: Thing[] }
function mark(t: Thing, k: number): void { t.x += k; }
export function total(us: Thing[]): number { let s = 0; for (const u of us) s += u.on ? u.x : u.name.length; return s; }
export function marked(us: Thing[], k: number): void { for (const u of us) if (u.on) mark(u, k); }
export function named(p: Pair): void { p.a.name += '!'; p.b.on = !p.b.on; }
export function linked(p: Pair, k: number): Thing | null { const made: Thing = { x: k, on: true, name: 'made', next: p.a, tags: ['t'] }; p.b.next = made; return made.next; }
export function shuffled(us: Thing[]): Thing { const last = us.pop()!; us[0] = last; us.push({ ...last, x: 7, next: last }); return last; }
export function tagged(us: Thing[]): number { for (const u of us) u.tags.push(u.name); return us.length; }
export function spared(t: Thing): void { t.spare = (t.spare ?? 4) + 1; }
`);
    const report = build({ files: [file], out: join(dir, 'out'), target: 'wasm', all: true });
    expect(report.kept).toEqual([]);
    const text = readFileSync(join(dir, 'out', `${report.name}.js`), 'utf8');
    const of = (name: string): string => /new __estella_Held\((.*?)\);/.exec(text.slice(text.indexOf(`export function ${name}(`)))![1]!;
    expect(JSON.parse(of('total'))).toEqual({ shapes: {}, kinds: {} });
    expect(JSON.parse(of('marked'))).toEqual({ shapes: { Thing: 1 }, kinds: {} });
    expect(JSON.parse(of('tagged'))).toEqual({ shapes: {}, kinds: { S: 1 } });
    const js = join(dir, 'things.mjs');
    writeFileSync(js, ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText);
    type Fns = Record<string, (...x: unknown[]) => unknown>;
    const [wasm, plain] = [await import(pathToFileURL(join(dir, 'out', `${report.name}.js`)).href) as Fns, await import(pathToFileURL(js).href) as Fns];
    interface Thing { x: number; on: boolean; name: string; next: Thing | null; tags: string[]; spare?: number }
    const world = (): { us: Thing[]; pair: { a: Thing; b: Thing; all: Thing[] } } => {
        const tags = ['shared'];
        const us = [0, 1, 2, 3].map((i): Thing => ({ x: i + 0.5, on: i % 2 === 0, name: `n${i}`, next: null, tags: i < 2 ? tags : [] }));
        us[1]!.next = us[3]!;
        us[3]!.next = us[1]!;
        us.push(us[2]!);
        return { us, pair: { a: us[0]!, b: us[1]!, all: us } };
    };
    /** Every object and array reached, numbered where first seen: two names for one are one number. */
    const shown = (...roots: unknown[]): string => {
        const ids = new Map<unknown, number>();
        return JSON.stringify(roots, (_, v: unknown) => {
            if (typeof v !== 'object' || v === null || v === roots) return v;
            if (ids.has(v)) return `#${ids.get(v)!}`;
            ids.set(v, ids.size);
            return v;
        });
    };
    const run = (fns: Fns): string[] => {
        const w = world(), p = w.pair;
        const calls: [string, unknown[]][] = [['total', [w.us]], ['marked', [w.us, 2]], ['named', [p]], ['linked', [p, 5]], ['spared', [w.us[2]]], ['spared', [w.us[2]]], ['tagged', [w.us]], ['shuffled', [w.us]], ['named', [{ a: w.us[1], b: w.us[1], all: [] }]], ['total', [w.us]]];
        return calls.map(([name, args]) => { const r = fns[name]!(...args); return `${name} ${shown(r, w)}`; });
    };
    expect(run(wasm)).toEqual(run(plain));
}, 120_000);

it.skipIf(!findEmcc())('asks its JS for the other case of what is not ASCII', async () => {
    const out = mkdtempSync(join(tmpdir(), 'estella-wasm-case-'));
    const file = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/case.ts');
    const report = build({ files: [file], out, target: 'wasm', all: true });
    expect(report.kept).toEqual([]);
    type Fns = Record<string, (...x: unknown[]) => unknown>;
    const [wasm, plain] = [await import(pathToFileURL(join(out, `${report.name}.js`)).href) as Fns, await import(pathToFileURL(file).href) as Fns];
    const texts = ['', 'a', 'Z', 'plain Text 09', '\u00e9T\u00c9', 'stra\u00dfe', '\u0130I\u0131i', '\u039f\u0394\u03a5\u03a3\u03a3\u0395\u03a5\u03a3 \u03a3', '\u4e2d\u6587 abc', '\ud801\udc28\ud800x', 'Mixed '.repeat(9000), 'x'.repeat(50000) + '\u00df', 'a/B.PNG', 'c.JPeg'];
    for (const s of texts) for (const f of ['upper', 'lower', 'both', 'extension', 'title']) expect(wasm[f]!(s) === plain[f]!(s), `${f} ${s.slice(0, 20)}`).toBe(true);
    expect([wasm.tally!(texts), wasm.same!('\u00c4b', '\u00e4B'), wasm.none!(['x'], 0), wasm.none!(['x'], 3)]).toEqual([plain.tally!(texts), plain.same!('\u00c4b', '\u00e4B'), 'X', plain.none!(['x'], 3)]);
}, 120_000);

/** Math as ECMAScript leaves it to each JS: answered by the one beside the module, and by no C. */
const MATH_TEXT = `
export function one(k: number, x: number): number {
    switch (k) {
        case 0: return Math.acos(x); case 1: return Math.acosh(x); case 2: return Math.asin(x); case 3: return Math.asinh(x); case 4: return Math.atan(x); case 5: return Math.atanh(x);
        case 6: return Math.cbrt(x); case 7: return Math.cos(x); case 8: return Math.cosh(x); case 9: return Math.exp(x); case 10: return Math.expm1(x); case 11: return Math.log(x);
        case 12: return Math.log1p(x); case 13: return Math.log2(x); case 14: return Math.log10(x); case 15: return Math.sin(x); case 16: return Math.sinh(x); case 17: return Math.tan(x);
        case 18: return Math.tanh(x); case 19: return x ** 0.5; case 20: return x ** 2; case 21: return Math.hypot(x);
        default: return Math.hypot();
    }
}
export function two(x: number, y: number): string { return \`\${Math.atan2(x, y)},\${Math.pow(x, y)},\${x ** y},\${Math.hypot(x, y)},\${Math.hypot(x, y, 1)},\${Math.hypot(1, x, 2, y)}\`; }
export function mixed(n: number): number { let t = 0; const c = Math.cos(n); for (let i = 0; i < n; i++) { const a = i * c + 0.5; let k = i | 0; k = (k * 7 + 3) & 1023; t += Math.floor(Math.hypot(a, k)) % 7 + (k > 500 ? Math.sin(a) : 0) + a * a * 0.001 - k / 3; for (let o = 0; o < 12; o++) t += (a * o - k) * 0.001; } return t; }
export function waves(n: number): number { let t = 0; for (let i = 0; i < n; i++) t += Math.sin(i) + Math.hypot(i, 2); return t; }
`;

it('is refused in C, what ECMAScript leaves of Math to each JS', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'estella-math-')), 'math.ts');
    writeFileSync(file, MATH_TEXT);
    expect(lowerModule([file]).exports).toEqual([]);
    const asked = lowerModule([file], { besideJs: true });
    expect([asked.diagnostics, asked.exports]).toEqual([[], ['one', 'two', 'mixed', 'waves']]);
    // One that only asks is no faster for being compiled.
    expect(['mixed', 'waves'].map((n) => betterInJs(asked.fns, asked.hosted, n) !== null)).toEqual([false, true]);
});

it.skipIf(!findEmcc())('answers with its JS\'s own Math, to the bit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'estella-wasm-math-'));
    const file = join(dir, 'math.ts');
    writeFileSync(file, MATH_TEXT);
    const report = build({ files: [file], out: join(dir, 'out'), target: 'wasm', all: true });
    expect(report.kept).toEqual([]);
    const js = join(dir, 'math.mjs');
    writeFileSync(js, ts.transpileModule(MATH_TEXT, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText);
    type Fns = Record<string, (...x: number[]) => unknown>;
    const [wasm, plain] = [await import(pathToFileURL(join(dir, 'out', `${report.name}.js`)).href) as Fns, await import(pathToFileURL(js).href) as Fns];
    const xs = [0, -0, 1, -1, 0.5, -0.5, 1e-9, -1e-300, 5e-324, 2, 3.7, -3.7, 10, 100.25, 709, 710, -745, 1e6, 2 ** 53, 1e300, -1e300, Infinity, -Infinity, NaN, Math.PI, Math.PI / 2];
    let seed = 1;
    for (let i = 0; i < 400; i++) { seed = (seed * 16807) % 2147483647; xs.push((seed / 2147483647 - 0.5) * 10 ** (i % 7 - 2)); }
    const wrong: string[] = [];
    for (let k = 0; k <= 22; k++) for (const x of xs) if (!Object.is(wasm.one!(k, x), plain.one!(k, x))) wrong.push(`${k} ${x}: ${String(wasm.one!(k, x))}, not ${String(plain.one!(k, x))}`);
    for (const x of xs.slice(0, 60)) for (const y of xs.slice(0, 60)) if (wasm.two!(x, y) !== plain.two!(x, y)) wrong.push(`${x} ${y}: ${String(wasm.two!(x, y))}, not ${String(plain.two!(x, y))}`);
    for (const n of [0, 1, 7, 1000, 2.5]) for (const f of ['mixed', 'waves']) if (!Object.is(wasm[f]!(n), plain[f]!(n))) wrong.push(`${f} ${n}`);
    expect(wrong.slice(0, 5)).toEqual([]);
}, 120_000);

it.skipIf(!findEmcc())('answers everyday forms as TypeScript does, as WebAssembly', async () => {
    const file = resolve(FIXTURE, '../forms.ts');
    const dir = mkdtempSync(join(tmpdir(), 'estella-wasm-forms-'));
    const report = build({ files: [file], out: join(dir, 'out'), target: 'wasm', all: true });
    expect(report.kept).toEqual([]);
    type Fns = Record<string, (...x: unknown[]) => unknown>;
    const wasm = await import(pathToFileURL(join(dir, 'out', `${report.name}.js`)).href) as Fns, plain = forms as unknown as Fns;
    const xs = [0, -0, 1, -1.5, 2.5, 7, 100, 1e-7, 123.456, 1e21, 2 ** 53, -(2 ** 60), 5e-324, 1.7976931348623157e308, NaN, Infinity];
    const texts = ['', '12', ' 0x1f ', '-7.25e2', '.5px', 'Infinity', 'zz', '9007199254740993', '\ud83d\ude00b', '\ud800', `4503599627370496.5${'0'.repeat(900)}1`];
    const lists = [[], [1], [3, -2, 0.5], [5, 5, NaN], [1e9, 2, 7, 8, 9]];
    const wrong: string[] = [];
    const one = (n: string, ...args: unknown[]): void => {
        const [a, b] = [wasm, plain].map((m) => { try { return m[n]!(...args.map((x) => (Array.isArray(x) ? [...x] : x))); } catch (e) { return `threw ${(e as Error).name}`; } });
        if (!Object.is(a, b)) wrong.push(`${n}(${args.map((x) => JSON.stringify(x) ?? String(x)).join(', ')}): ${String(a)}, not ${String(b)}`);
    };
    for (const x of xs) {
        for (const n of ['enums', 'laterSwitch', 'readAny', 'fixed', 'shown', 'based', 'made', 'walked', 'corners', 'changing', 'methods']) one(n, x);
        for (const d of [0, 3, 16, 36, 100, 101, NaN]) { one('fixedAt', x, d); one('basedAt', x, d); }
        for (const y of xs) { one('size', x, y); one('hexOf', x, y); }
        for (const l of lists) one('mostOf', l, x);
        for (const s of texts.slice(0, 4)) one('later', x, s);
    }
    for (const n of [0, 1, 5, 12]) { one('options', n); one('filled', n); one('sizedArray', n); one('cutTo', [1, 2, 3], n); }
    for (const n of [-1, 1.5, NaN]) { one('sizedArray', n); one('cutTo', [1, 2, 3], n); }
    for (const s of texts) for (const n of ['read', 'readPlus', 'readFloat', 'readInt', 'readHex', 'readAny', 'letters', 'points', 'unpaired']) one(n, s);
    for (const s of texts) for (const r of [2, 10, 16, 36, 37, 0]) one('readBase', s, r);
    for (const l of lists) for (const s of ['', 'long']) one('enumIndex', l, s);
    for (const l of lists) for (const n of ['enumFields', 'laterInLoop', 'placed', 'most']) one(n, l);
    for (const x of [true, false, null, undefined]) one('readAny', x);
    one('readEach', texts); one('readFlag', true); one('readMaybe', undefined); one('readMaybe', 4);
    expect(wrong.slice(0, 5)).toEqual([]);
}, 120_000);
