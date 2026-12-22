// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    hosts.test.ts — objects JS holds, asked from compiled code (host.ts): fixtures/hosts.ts run as TypeScript, by the
 *          interpreter, over the SSA and as WebAssembly, each on objects of its own, comparing what is answered, what is
 *          thrown, what the objects saw in turn and what they are left as; and nothing left standing for any of them.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, findEmcc } from '../src/build';
import { betterInJs, callFn, lowerModule, setHostModule, uninstallEngine, verifyFn, type FnArg } from '../src/index';
import { buildSsa } from '../src/ssa';
import { runSsa } from './ssaInterp';
import * as source from './fixtures/hosts';

uninstallEngine();

const FIXTURE = resolve(fileURLToPath(new URL('.', import.meta.url)), 'fixtures/hosts.ts');
type Fns = Record<string, (...a: unknown[]) => unknown>;
const NUMBERS = [0, 1, 3, 7, 20, 60, -4, 2.5, NaN];
const TEXTS = ['', 'a', 'Bob', 'é中'];

describe('what JS holds', () => {
    const lowered = lowerModule([FIXTURE]);

    it('every function but one holding such an object in one of its own lowers', () => {
        expect(lowered.refused.map((r) => r.name)).toEqual(['kept']);
        for (const f of lowered.fns.values()) expect(verifyFn(f, lowered.fns, lowered.structs), f.name).toEqual([]);
        expect(lowered.hosted.has('counts')).toBe(true);
    });

    it('makes only the function that hands on what may not be there throw, and none that calls the same callback', () => {
        const file = join(mkdtempSync(join(tmpdir(), 'estella-hosts-')), 'module.ts');
        writeFileSync(file, `export interface World { has(id: number): boolean; ready: Promise<void> }
type Is = (id: number) => boolean;
export function firstFree(start: number, taken: Is): number { let id = start; while (taken(id)) { id = (id + 1) % 100; if (id === start) throw new Error('none'); } return id; }
export function some(xs: number[], is: Is): boolean { return is(xs[3]!); }
export function free(w: World, xs: number[]): number { const is: Is = (id) => w.has(id); return some(xs, is) ? firstFree(xs.length, is) : -1; }
`);
        const l = lowerModule([file], { besideJs: true });
        expect([l.diagnostics, l.exports, [...l.guarded]]).toEqual([[], ['firstFree', 'some', 'free'], ['some']]);
    });

    it('leaves to JS what asks in a loop, and what does little', () => {
        const file = join(mkdtempSync(join(tmpdir(), 'estella-hosts-')), 'module.ts');
        writeFileSync(file, 'class D { f: Function[] = []; n = 1; get(i: number): number { return i; } }\n'
            + 'function heavy(x: number): number { let a = x; for (let i = 0; i < 5000; i++) a = a * 0.5 + i; return a; }\nfunction asks(d: D): number { return d.n; }\n'
            + 'export function looped(d: D, k: number): number { let s = 0; for (let i = 0; i < k; i++) s += asks(d); return s; }\n'
            + 'export function mapped(d: D, k: number): number { return [k, 2].map((x) => d.get(x)).length; }\n'
            + 'export function only(d: D): number { return d.n + d.get(2); }\nexport function works(d: D): number { return heavy(d.n); }\nexport function plain(n: number): number { return heavy(n); }\n'
            + 'export function few(xs: Float32Array): number { let s = 0; for (let i = 0; i < 9; i++) for (let j = 0; j < 9; j++) s += xs[i * j]!; return s; }\nexport function many(xs: Float32Array): number { let s = 0; for (let i = 0; i < xs.length; i++) s += xs[i]!; return s; }\n');
        const own = lowerModule([file]);
        expect(own.refused).toEqual([]);
        expect(own.exports.filter((n) => own.hosted.has(n) && betterInJs(own.fns, own.hosted, n))).toEqual(['looped', 'mapped', 'only']);
        expect(own.hosted.has('plain')).toBe(false);
        expect(betterInJs(own.fns, own.hosted, 'plain')).toBeNull();
        // Counted where the source says how many: a call costs more than so few passes win.
        expect(['few', 'many'].map((n) => betterInJs(own.fns, own.hosted, n) !== null)).toEqual([true, false]);
    });

    const names = lowered.exports;
    /** Every call, each on a bus of its own but the shared one's: what it answered or threw, and what the bus is left as. */
    const trace = (fns: Fns, shared: source.Bus): string[] => {
        const out: string[] = [];
        for (const name of names) {
            const params = lowered.fns.get(name)!.params;
            for (let k = 0; k < 18; k++) {
                const bus = new source.Bus();
                const args = params.map((p, i) => (p.type.k === 'obj' ? (p.type.nil && k % 5 === 4 ? null : bus) : p.type.k === 'string' ? TEXTS[(k + i) % TEXTS.length] : NUMBERS[(k * 3 + i) % NUMBERS.length]));
                shared.count = k;
                let said: string;
                try { said = JSON.stringify(fns[name]!(...args)); } catch (e) { said = `threw ${e instanceof Error ? `${e.constructor.name} ${e.name} ${name === 'nothing' || name === 'lied' ? '' : e.message}${(e as source.Custom).code ?? ''}` : JSON.stringify(e)}`; }
                out.push(`${name} ${k}: ${said} ${bus.log.join(',')} ${bus.count} ${bus.title} ${bus.limit} ${JSON.stringify(bus.bag)} ${shared.count}`);
            }
        }
        return out;
    };
    /** `run` with the module's own exports behind it, and what a lie is: JS goes on with it, and compiled code throws. */
    const want = trace(source as unknown as Fns, source.shared).map((l) => (l.startsWith('lied') ? l.replace('"x1"', 'threw TypeError TypeError ') : l));

    it('answers as TypeScript does, interpreted', () => {
        setHostModule(source as unknown as Record<string, unknown>);
        const run = Object.fromEntries(names.map((n) => [n, (...a: unknown[]) => callFn(lowered.fns, n, a as FnArg[])]));
        expect(trace(run, source.shared)).toEqual(want);
        const ssa = new Map([...lowered.fns].map(([n, f]) => [n, buildSsa(f)]));
        const again = Object.fromEntries(names.map((n) => [n, (...a: unknown[]) => runSsa(ssa, n, a as FnArg[])]));
        expect(trace(again, source.shared)).toEqual(want);
    });

    it.skipIf(!findEmcc())('answers as TypeScript does as WebAssembly, gives JS back what it threw, and leaves nothing standing', async () => {
        const out = mkdtempSync(join(tmpdir(), 'estella-build-hosts-'));
        const report = build({ files: [FIXTURE], out, target: 'wasm', all: true });
        expect(report.compiled).toEqual([...names]);
        const file = join(out, 'hosts.js');
        // What stands for an object, asked of the wrapper itself.
        writeFileSync(join(out, 'probe.js'), `${(await import('node:fs')).readFileSync(file, 'utf8')}\nexport const standing = () => __estella_things_at.size;\n`);
        const wasm = (await import(pathToFileURL(join(out, 'probe.js')).href)) as unknown as Fns & { shared: source.Bus; Custom: typeof source.Custom; standing(): number };
        const own = (l: string): string => l;
        expect(trace(wasm, wasm.shared).map(own)).toEqual(want);
        const thrown = new wasm.Custom(9);
        const bus = Object.assign(new source.Bus(), { fail() { throw thrown; } });
        for (const f of ['uncaught', 'rethrown']) { let got: unknown; try { wasm[f]!(bus, 1); } catch (e) { got = e; } expect(got).toBe(thrown); }
        expect(wasm['caught']!(bus, 1)).toBe('custom 9Custom');
        expect(wasm.standing()).toBe(0);
    }, 120_000);
});
