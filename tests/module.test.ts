// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    module.test.ts — the language layer, with no engine installed: a
 *          module's exported functions lower, verify, and run the same as
 *          TypeScript, through the interpreter and as C, bit for bit.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { callFn, findHostCC, lowerModule, printFn, verifyFn } from '../src/index';
import * as source from './fixtures/functions';
import { differential, type Native } from './differential';
import { uninstallEngine } from '../src/engine';

// The suite's setup installs the fixture engine; this layer is proved without one.
uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/functions.ts');
const lowered = lowerModule([FIXTURE]);
const NATIVE = source as unknown as Native;

describe('a module of plain functions, with no engine installed', () => {
    it('lowers every export the language layer covers, and says why for the rest', () => {
        expect(lowered.exports).toEqual([
            'lerp', 'clamp', 'dist2', 'signum', 'inside', 'wrap', 'rounding', 'pick', 'either',
            'later', 'ignores', 'blend', 'nested', 'triangle', 'skipping', 'newton', 'collatz', 'firstAbove',
            'nestedLoops', 'bits', 'shifts', 'hash', 'xorshift', 'popcount', 'narrow',
            'sum', 'scale', 'raise', 'bytes', 'narrowInts', 'tail', 'insertionSort',
            'length', 'add', 'advance', 'spawn', 'midpoint', 'orbit', 'forward', 'fill', 'fillTwice',
            'walkers', 'reverse', 'doubling', 'blendInto', 'rowSums', 'prefix', 'zeroMinus',
        ]);
        const why = lowered.diagnostics.map((d) => d.message);
        expect(why).toHaveLength(1);
        expect(why[0]).toMatch(/^label: toLocaleUpperCase depends on the language/);
        // A helper is lowered for the exports that call it, and is not one.
        expect([...lowered.fns.keys()]).toEqual(expect.arrayContaining(['square', 'magnitude']));
        expect(printFn(lowered.fns.get('clamp')!)).toContain('if (y < lo)');
    });

    it('verifies', () => {
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
    });

    it('refuses a function that can end without returning', () => {
        const dir = mkdtempSync(join(tmpdir(), 'estella-module-'));
        const file = join(dir, 'open.ts');
        writeFileSync(file, 'export function open(x: number): number {\n'
            + '    if (x > 0) { return 1; }\n    return x > 0 ? 2 : 3;\n}\n'
            + 'export function gap(x: number): number {\n    let y = x;\n    if (y > 0) { return y; }\n'
            + '    y = 2;\n    if (y > x) { return y; }\n}\n');
        const r = lowerModule([file]);
        expect(r.exports).toEqual(['open']);
        expect(r.diagnostics[0]!.message).toMatch(/^gap: /);
    });

    it('copies no object where one differs from its copy: held by value one is refused, and by reference it is itself', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'estella-module-'));
        const text = [
            'interface P { x: number; y: number }',
            'interface Q { p: P; m: number }',
            'export function handsBack(a: P): P { return a; }',
            'export function part(q: Q): P { return q.p; }',
            'export function replace(a: P, b: P): number { a = b; return a.x; }',
            'export function inner(q: Q, b: P): number { q.p = b; b.x = 5; return q.p.x; }',
            'export function shared(a: P): Q { return { p: a, m: 1 }; }',
            'export function same(a: P, b: P): boolean { return a === b; }',
            'export function fine(q: Q): P { const r = { x: q.p.x, y: q.m }; return r; }',
        ];
        const file = join(dir, 'objects.ts');
        writeFileSync(file, text.join('\n'));
        const r = lowerModule([file]);
        expect(r.exports).toEqual(['fine']);
        const why = Object.fromEntries(r.diagnostics.map((d) => d.message.split(': ')).map(([n, ...m]) => [n, m.join(': ')]));
        expect(why).toEqual({
            handsBack: 'a function returns an object it made, not one it was given or a part of one',
            part: 'a function returns an object it made, not one it was given or a part of one',
            replace: 'an object is not replaced whole; assign its fields',
            inner: 'an object is not replaced whole; assign its fields',
            shared: "field 'p' holds an object, and is given a new one: `{ ... }`",
            same: "operator '==' applied to an object",
        });
        // Beside JS every object is held by reference; so is one here, once a `let` holds it or it is made for an argument.
        const more = [...text, 'export function viaLet(a: P): number { let b = a; b.y = 3; b = { x: 1, y: a.y }; return b.x + b.y; }',
            'function dot(a: P, b: P): number { return a.x * b.x + a.y * b.y; }', 'export function literalArg(a: P): number { return dot(a, { x: 1, y: 2 }); }'].join('\n');
        const held = join(dir, 'held.ts');
        writeFileSync(held, more);
        const js = join(dir, 'held.mjs');
        writeFileSync(js, ts.transpileModule(more, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText);
        const native = await import(pathToFileURL(js).href) as Native;
        for (const whole of [lowerModule([held]), lowerModule([file], { besideJs: true })]) {
            expect(whole.diagnostics).toEqual([]);
            const d = differential(whole, native, whole.exports, { calls: 60, seed: 3 });
            expect([d.build, d.run]).toEqual([null, null]);
            expect([...d.interpreted, ...d.compiled].slice(0, 3)).toEqual([]);
        }
    });

    it('refuses comparing two values that may both be a read from outside an array', () => {
        // JS has undefined === undefined; compiled, both are NaN, which equals nothing. Held by a const of the function's
        // own (`self`) it is told from NaN instead: fixtures/bufs.ts selfSame answers as JS.
        const dir = mkdtempSync(join(tmpdir(), 'estella-module-'));
        const file = join(dir, 'undefined.ts');
        writeFileSync(file, [
            'function at(a: Float64Array, i: number): number { return a[i]; }',
            'export function self(a: Float64Array, i: number): boolean { const v = a[i]; return v === v; }',
            'export function viaCall(a: Float64Array, i: number): boolean { return at(a, i) !== a[i + 1]; }',
            'export function viaField(a: Float64Array, i: number): boolean { const o = { x: a[i], y: 0 }; return o.x === a[i]; }',
            'export function viaChoice(a: Float64Array, i: number): boolean { const v = i > 0 ? a[i] : 1; return v === a[0]; }',
            'export function oneSide(a: Float64Array, i: number): boolean { return a[i] === i && a[i] + 0 === a[0] + 0; }',
            // A parameter is such a read when a call passes it one, and JS passes undefined on.
            'function same(p: number, q: number): boolean { return p === q; }',
            'export function passes(a: Float64Array, i: number): boolean { return same(a[i], a[i + 1]); }',
            'function alike(p: number, q: number): boolean { return p === q; }',
            'export function numbers(x: number, y: number): boolean { return alike(x, y); }',
            // Compared, a read was a number on the side where the comparison held.
            'export function checked(a: Float64Array, i: number): boolean { const v = a[i]; return v < 10 ? v === a[0] : false; }',
        ].join('\n'));
        const r = lowerModule([file]);
        expect(r.exports).toEqual(['self', 'viaField', 'viaChoice', 'oneSide', 'passes', 'numbers', 'checked']);
        // Put in a field that holds numbers, or handed to a function that takes them, one that is not there throws.
        expect([...r.guarded].sort()).toEqual(['passes', 'viaField']);
        expect(r.diagnostics.map((d) => d.message.split(':')[0]).sort())
            .toEqual(['viaCall']);
    });

    it('writes an element back through its own conversion', () => {
        // Outside the fixture: a project with noUncheckedIndexedAccess cannot write these.
        const dir = mkdtempSync(join(tmpdir(), 'estella-module-'));
        const file = join(dir, 'compound.ts');
        writeFileSync(file, 'export function bump(a: Uint8Array, b: Float32Array): number {\n'
            + '    a[0] += 1;\n    a[1]++;\n    --a[2];\n    b[0] *= 3;\n    b[1] /= 3;\n    return a[0] + a[1] + a[2] + b[0] + b[1];\n}\n');
        const r = lowerModule([file]);
        expect(r.diagnostics).toEqual([]);
        const a = new Uint8Array([255, 7, 0]);
        const b = new Float32Array([0.1, 1]);
        const out = callFn(r.fns, 'bump', [a, b]);
        expect([...a]).toEqual([0, 8, 255]);
        expect([...b]).toEqual([Math.fround(Math.fround(0.1) * 3), Math.fround(1 / 3)]);
        expect(out).toBe(0 + 8 + 255 + Math.fround(Math.fround(0.1) * 3) + Math.fround(1 / 3));
    });

    it('runs the same as TypeScript, through the interpreter and as C', () => {
        expect(findHostCC(), 'a host C compiler').not.toBeNull();
        const r = differential(lowered, NATIVE, lowered.exports);
        expect(r.build, 'the generated C must compile without a warning').toBeNull();
        expect(r.run).toBeNull();
        expect(r.interpreted.slice(0, 10)).toEqual([]);
        expect(r.compiled.slice(0, 10)).toEqual([]);
    });
});
