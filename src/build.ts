// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    build.ts
 * @brief   A TypeScript module to C, or to WebAssembly behind a JS module with
 *          the same exports, types and answers.
 *
 * @details `c` writes the module's functions as C and the header a caller
 *          includes. `wasm` builds that C with emcc and writes beside it:
 *          the sources as JavaScript (each function JS keeps), their `.d.ts`,
 *          and `<name>.js`, which re-exports everything and puts each function
 *          the layer compiled in front of its JS one. A call runs the wasm
 *          unless its arrays are not the typed arrays it compiled for, or two
 *          of them share bytes — a copy into wasm memory and back would split
 *          what JS shares — and then the JS one runs. Either way the answer is
 *          the same, so the wrapper is the module.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import { CFLAGS, emitModuleC } from './codegen';
import { crossesInMemory, inMemoryName, nilNumber } from './codegen/functions';
import { betterInJs, HOST_ERROR, isHostType } from './host';
import { inHostMemory } from './codegen/hostC';
import { withNil, collKind, heldBy, nativeElem, CTOR_OF, KIND, STATE, type EirFn, type EirType, type StructDef } from './eir';
import { lowerModule, type ModuleLowering } from './frontend';
import { readOnlyParams, writtenKinds, type Written } from './effects';
import { HOLE_HI, HOLE_LO } from './runtime';

export type BuildTarget = 'c' | 'wasm';

export interface BuildOptions {
    /** The module's source files; the first is its entry, whose exports the wrapper has. */
    readonly files: readonly string[];
    /** Where to write. */
    readonly out: string;
    /** The base name of what is written; the entry's file name by default. */
    readonly name?: string;
    readonly target: BuildTarget;
    /** The emcc to build wasm with; else $EMCC, `emcc` on PATH, or $EMSDK's. */
    readonly emcc?: string;
    /** Compile what JS would be faster at too: one that does little, or asks things of JS in a loop (host.ts betterInJs). */
    readonly all?: boolean;
}

export interface BuildReport {
    readonly name: string;
    readonly target: BuildTarget;
    /** Exported functions compiled: to C, or to wasm behind the wrapper. */
    readonly compiled: readonly string[];
    /** Exported functions left to JS, and why. */
    readonly kept: readonly { readonly name: string; readonly why: string }[];
    /** Every file written, by path. */
    readonly written: readonly string[];
}

/** An emcc to run, or null. */
export function findEmcc(): string | null {
    const env = process.env['EMCC'];
    if (env && existsSync(env)) return env;
    const win = process.platform === 'win32';
    const onPath = spawnSync(win ? 'where' : 'which', ['emcc'], { encoding: 'utf8' });
    if (onPath.status === 0) {
        const first = onPath.stdout.split(/\r?\n/).find((l) => l.trim().length > 0);
        if (first) return first.trim();
    }
    const sdk = process.env['EMSDK'];
    if (sdk) {
        const at = join(sdk, 'upstream', 'emscripten', win ? 'emcc.bat' : 'emcc');
        if (existsSync(at)) return at;
    }
    return null;
}

/** The numbers that cross in memory (functions.ts `crossesInMemory`) have this many places, one a parameter. */
const SLOTS = 32;

/**
 * Whether the wrapper can pass a function's values across: numbers, booleans, typed arrays, strings, arrays, objects
 * Sets, Maps and objects held by reference. Not an instance of a class, whose methods JS would miss.
 */
function crossable(f: EirFn, structs: ReadonlyMap<string, StructDef>): boolean {
    const value = (t: EirType, seen: readonly string[] = []): boolean => {
        switch (t.k) {
            case 'f64': case 'bool': case 'array': case 'buf': case 'string': return true;
            case 'list': return value(t.elem, seen);
            case 'set': return !t.weak && value(t.key, seen);
            case 'map': return !t.weak && value(t.key, seen) && value(t.value, seen);
            // One of any type crosses as what it is only where nothing held by reference may come back in it.
            case 'mix': return !t.open && t.of.every((x) => value(x, seen));
            case 'obj': {
                const def = structs.get(t.name)!;
                if (def.host) return seen.length === 0;
                return !def.cls && !def.error && !def.fn && (seen.includes(t.name) || def.fields.every(([, ft]) => value(ft, [...seen, t.name])));
            }
            default: return false;
        }
    };
    return f.params.length <= SLOTS && f.params.every((p) => value(p.type) || (p.type.k === 'mix' && p.type.open)) && (value(f.ret) || f.ret.k === 'void') && f.ret.k !== 'array';
}

/**
 * Whether a call leaves something in both: one the types allow may still be left to JS (arrays that share memory,
 * objects with more than their shape), and an array or an object answered may be one a variable holds, JS given a copy.
 */
function mayFallBack(f: EirFn): boolean {
    return ['list', 'obj', 'buf', 'mix', 'map', 'set'].includes(f.ret.k) || f.params.some((p) => ['list', 'obj', 'buf', 'mix', 'map', 'set'].includes(p.type.k)) || f.params.filter((p) => p.type.k === 'array').length > 1;
}

/**
 * The functions of `fns` to leave to JS, each with the variable that says so. A module variable here is another than
 * the JS module's: so all that may reach one runs here, or none of it does.
 */
function split(fns: readonly EirFn[], variables: ModuleLowering['variables'], hosted: ReadonlySet<string>): Map<string, string> {
    const out = new Map<string, string>();
    for (let more = true; more;) {
        more = false;
        for (const v of variables) {
            if (!v.changes) continue;
            const here = fns.filter((f) => v.reach.has(f.name) && !out.has(f.name));
            const whole = !v.exported && here.length === [...v.reach.values()].filter((open) => open).length && !here.some((f) => mayFallBack(f) || hosted.has(f.name));
            if (whole) continue;
            for (const f of here) { out.set(f.name, v.name); more = true; }
        }
    }
    return out;
}


/** The directory every file is under. */
function rootOf(files: readonly string[]): string {
    const parts = files.map((f) => dirname(resolve(f)).split(sep));
    const first = parts[0]!;
    let n = first.length;
    for (const p of parts) {
        let k = 0;
        while (k < n && p[k] === first[k]) k++;
        n = k;
    }
    return first.slice(0, n).join(sep);
}

/** A relative import as Node and browsers load it: with its `.js`. */
function withJs(code: string): string {
    return code.replace(/(\bfrom\s*|\bimport\s*\(\s*)(['"])(\.{1,2}\/[^'"]+)\2/g, (_m, head: string, q: string, spec: string) => {
        const ext = extname(spec);
        const to = ext === '.ts' ? `${spec.slice(0, -3)}.js` : ext === '' ? `${spec}.js` : spec;
        return `${head}${q}${to}${q}`;
    });
}

/** The module JS keeps, and its declarations: every source file under `js/`, as it was laid out. */
function writeJs(files: readonly string[], out: string, written: string[]): string {
    const root = rootOf(files);
    for (const file of files) {
        const text = readFileSync(file, 'utf8');
        const js = ts.transpileModule(text, {
            fileName: file,
            compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
        }).outputText;
        const to = join(out, 'js', relative(root, resolve(file))).replace(/\.ts$/, '.js');
        mkdirSync(dirname(to), { recursive: true });
        writeFileSync(to, withJs(js));
        written.push(to);
    }
    const program = ts.createProgram([...files], {
        target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
        strict: true, skipLibCheck: true, declaration: true, emitDeclarationOnly: true,
        rootDir: root, outDir: join(out, 'js'),
    });
    program.emit(undefined, (path, text) => {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
        written.push(path);
    });
    return `./js/${relative(root, resolve(files[0]!)).split(sep).join('/').replace(/\.ts$/, '.js')}`;
}

/** The wrapper: the JS __estella_module re-exported, each compiled function in front of its JS one. */
type ShapeEntry = Readonly<{ kind: number; tuple?: true; members?: unknown; fields: readonly (readonly [string, unknown, number, number])[] }>;

/**
 * The module's shapes, as its wrapper reads them. A plain one has the check of an object, its way in and its way back
 * written out field by field, where the general ones go by the table: most objects handed over are of a few numbers.
 */
function shapesText(shapes: Readonly<Record<string, ShapeEntry>>): string {
    const plain = (s: ShapeEntry): boolean => !s.tuple && !s.members && s.fields.length <= 31 && s.fields.every(([n, k]) => k !== 'k' && n !== '__proto__');
    const typeOfs: Readonly<Record<string, string>> = { n: 'number', b: 'boolean', s: 'string' };
    const own = (n: string): string => JSON.stringify(n);
    const code = ([name, s]: readonly [string, ShapeEntry]): string => {
        const at = `__estella_shapes[${own(name)}]`;
        const flat = s.fields.every(([, k]) => typeof k === 'string' && k in typeOfs);
        const fits = s.fields.flatMap(([n, k, nil], j) => {
            const is = typeof k === 'string' && k in typeOfs ? `typeof d.value === '${typeOfs[k]!}'` : `__estella_fits(d.value, ${at}.fields[${j}][1], ${nil}, seen)`;
            const may = `d.writable && (${is}${nil ? ` || ('value' in d && __estella_none(d.value, ${nil}))` : ''})`;
            return [`        d = Object.getOwnPropertyDescriptor(o, ${own(n)});`, nil & 1 ? `        if (d) { if (!(${may})) return false; present++; }` : `        if (!d || !(${may})) return false;`];
        });
        const must = s.fields.filter(([, , nil]) => !(nil & 1)).length;
        const put = s.fields.map(([n, k, nil], j) => (k === 'n' && !nil ? `        __estella_f64[(at >>> 3) + ${2 + j}] = o[${own(n)}];`
            : k === 'b' && !nil ? `        __estella_u32[(at >>> 2) + ${4 + 2 * j}] = o[${own(n)}] ? 1 : 0; __estella_u32[(at >>> 2) + ${5 + 2 * j}] = 0;` : null));
        // The numbers first: what the others make may move the memory's views.
        const rest = s.fields.flatMap(([n], j) => (put[j] === null ? [`        __estella_field_in(at, ${j}, ${at}.fields[${j}][1], o[${own(n)}], held);`] : []));
        const get = s.fields.map(([n, k, nil, opt], j) => (k === 'n' && !nil ? `        if (bits & ${1 << j}) o[${own(n)}] = __estella_f64[(at >>> 3) + ${2 + j}];`
            : k === 'b' && !nil ? `        if (bits & ${1 << j}) o[${own(n)}] = __estella_u32[(at >>> 2) + ${4 + 2 * j}] !== 0;`
                : `        if (bits & ${1 << j}) { const v = __estella_field_of(at, ${j}, ${at}.fields[${j}][1], held); if (v !== undefined || ${own(n)} in o${opt ? '' : ' || !held.objects.has(o)'}) o[${own(n)}] = v; }`));
        return `Object.assign(${at}, {
    flat: ${flat},
    fits(o, seen) {
        if (typeof o !== 'object' || o === null || Object.getPrototypeOf(o) !== Object.prototype) return false;
        let d, present = ${must};
${fits.join('\n')}
        return Object.keys(o).length === present;
    },
    put(o, at, held) {
${[...put.filter((x) => x !== null), ...rest].join('\n')}
    },
    get(o, at, held, bits) {
${get.join('\n')}
    },
});`;
    };
    return [`const __estella_shapes = ${JSON.stringify(Object.fromEntries(Object.entries(shapes).map(([n, s]) => [n, { name: n, ...s }])))};`,
        ...Object.entries(shapes).filter(([, s]) => plain(s)).map(code)].join('\n');
}

/** Whether `t` is an array of boxed elements. */
const anyList = (t: EirType): boolean => t.k === 'list' && !nativeElem(t.elem);

function wrapper(name: string, entry: string, fns: readonly EirFn[], structs: ReadonlyMap<string, StructDef>, throws: boolean, throwsValues: boolean, stateful: ReadonlySet<string>, hosts: readonly EirFn[], readOnly: ReadonlyMap<string, ReadonlySet<number>>, writes: ReadonlyMap<string, Written>, { cases, jsMath }: { readonly cases: boolean; readonly jsMath: boolean }): string {
    const boxed = [...structs.values()].filter((d) => d.boxed);
    const isHost = (t: EirType): boolean => isHostType(withNil(t, 0));
    const shapeOf = (t: EirType): string | null => {
        if (isHost(t)) return null;
        const o = t.k === 'obj' ? t : t.k === 'list' && t.elem.k === 'obj' ? t.elem : null;
        return o && o.k === 'obj' ? `__estella_shapes.${o.name}` : null;
    };
    // Each shape held by reference: its place among them (es_obj_new's kind), and each field's kind.
    /** Whether every field of a shape may cross. */
    const shapeCrosses = (name: string, seen: readonly string[] = []): boolean => {
        const d = structs.get(name)!;
        const may = (t: EirType): boolean => ((t.k === 'mix' && t.open) || ((t.k === 'set' || t.k === 'map') && t.weak) ? false : t.k === 'obj' ? seen.includes(t.name) || shapeCrosses(t.name, [...seen, name]) : heldBy(t, structs).every(may));
        return !d.cls && !d.error && !d.fn && !d.own && d.fields.every(([, t]) => may(t));
    };
    const boxedKind = (t: EirType): unknown => (t.k === 'mix' ? fieldKind(t) : { m: [fieldKind(t)] });
    const fieldKind = (t: EirType): unknown => (t.k === 'list' && !nativeElem(t.elem) ? { A: boxedKind(t.elem), nil: t.elem.nil ?? 0 }
        : t.k === 'set' || t.k === 'map' ? {
            T: `es_${t.k}_${collKind(t)}`, c: t.k === 'map' && t.table ? 't' : t.k, k: collKind(t)[0] === 'm' ? boxedKind(t.key) : fieldKind(t.key), kn: t.key.nil ?? 0,
            ...(t.k === 'map' ? { v: collKind(t)[1] === 'm' ? boxedKind(t.value) : fieldKind(t.value), nil: t.value.nil ?? 0 } : {}),
        } : t.k === 'mix' ? { m: t.of.map(fieldKind) } : t.k === 'buf' ? { b: CTOR_OF[t.elem] } : t.k === 'bool' ? 'b' : t.k === 'f64' ? 'n' : t.k === 'string' ? 's'
        : t.k === 'obj' ? { o: t.name } : t.k === 'list' && t.elem.k === 'obj' ? { L: t.elem.name } : t.k === 'list' && t.elem.k === 'string' ? 'S' : 'l');
    const shapes = Object.fromEntries(boxed.flatMap((d, kind) => (d.cls || d.fn || d.own || d.name === STATE || !shapeCrosses(d.name) ? [] : [[d.name, { kind, ...(d.tuple ? { tuple: true } : {}), 
        ...(d.family ? { members: d.family.map(({ types, ...m }) => (types ? { ...m, kinds: Object.fromEntries(Object.entries(types).map(([n, t]) => [n, boxedKind(t)])) } : m)) } : {}), fields: d.fields.map(([n, t]) => [n, n === KIND ? 'k' : fieldKind(t), t.nil ?? 0, d.optional?.includes(n) ? 1 : 0]) }]])));
    const hasTables = JSON.stringify([fns.map((f) => [f.params, f.ret]), shapes]).match(/"k":"(set|map)"|"T":/) !== null;
    const hasMix = hosts.length > 0 || JSON.stringify([fns.map((f) => [f.params, f.ret]), shapes]).match(/"k":"mix"|"m":/) !== null;
    const hasBufs = JSON.stringify([fns.map((f) => [f.params, f.ret]), shapes]).match(/"k":"buf"|\{"b":/) !== null;
    /** Whether a value of type `t` may hold a typed array, at any depth. */
    const mayHoldBuf = (t: EirType, seen = new Set<string>()): boolean => {
        if (t.k === 'buf' || (t.k === 'mix' && t.open)) return true;
        if (t.k === 'obj') { if (seen.has(t.name)) return false; seen.add(t.name); }
        return heldBy(t, structs).some((x) => mayHoldBuf(x, seen));
    };
    /** What of its copies the wrapper of `name` reads back: by shape a bit for each field, by kind the arrays and collections; null for all. */
    const writtenBy = (name: string): string => {
        const w = writes.get(name);
        if (!w || w.any) return 'null';
        const masks = Object.entries(shapes).flatMap(([shape, { fields }]) => {
            const bits = (fields as unknown as readonly (readonly [string])[]).reduce((m, [n], j) => (w.fields.has(`${shape}.${n}`) ? m | (j < 31 ? 1 << j : -1) : m), 0);
            return bits === 0 ? [] : [[shape, bits] as const];
        });
        return JSON.stringify({ shapes: Object.fromEntries(masks), kinds: Object.fromEntries([...w.kinds].map((k) => [k, 1])) });
    };
    const functions = fns.map((f) => {
        const params = f.params.map((_, i) => `p${i}`);
        const arrays = f.params.flatMap((p, i) => (p.type.k === 'array' ? [{ i, ctor: CTOR_OF[p.type.elem]! }] : []));
        const lines = [`export function ${f.name}(${params.join(', ')}) {`];
        // What reaches the module's own variables may not run as JS, which has others: a caller the types do not allow is told so.
        const other = stateful.has(f.name) ? `throw new TypeError('${f.name}: an argument of another type than it is declared with');` : `return __estella_js.${f.name}(${params.join(', ')});`;
        /** What a check of parameter i lets through besides its kind: the nothing its type has. */
        const orNone = (i: number): string => (f.params[i]!.type.nil ? ` && !__estella_none(p${i}, ${f.params[i]!.type.nil})` : '');
        for (const a of arrays) lines.push(`    if (!(p${a.i} instanceof ${a.ctor})) ${other}`);
        const texts = f.params.flatMap((p, i) => (p.type.k === 'string' ? [i] : []));
        for (const i of texts) lines.push(`    if (typeof p${i} !== 'string'${orNone(i)}) ${other}`);
        if (arrays.length > 1) lines.push(`    if (__estella_shared(${arrays.map((a) => `p${a.i}`).join(', ')})) ${other}`);
        // An array of numbers and nothing else: holes are fine, an element that is no number or a key that is no index is not.
        const lists = f.params.flatMap((p, i) => (p.type.k === 'list' && p.type.elem.k === 'f64' && !p.type.elem.nil ? [i] : []));
        // A function with objects keeps every array and object it hands over in one place, so one held twice is one.
        const textList = (t: EirType): boolean => t.k === 'list' && t.elem.k === 'string';
        const objectsIn = f.params.some((p) => shapeOf(p.type) || textList(p.type) || p.type.k === 'buf' || p.type.k === 'mix' || p.type.k === 'map' || p.type.k === 'set' || anyList(p.type)) || f.ret.k === 'mix' || f.ret.k === 'map' || f.ret.k === 'set' || anyList(f.ret) || shapeOf(f.ret) !== null || textList(f.ret) || f.ret.k === 'buf';
        const bufs = f.params.flatMap((p, i) => (p.type.k === 'buf' ? [{ i, ctor: CTOR_OF[p.type.elem]! }] : []));
        for (const b of bufs) lines.push(`    if (!(p${b.i} instanceof ${b.ctor})${orNone(b.i)}) ${other}`);
        const slists = f.params.flatMap((p, i) => (textList(p.type) ? [i] : []));
        for (const i of slists) lines.push(`    if (!__estella_text_list(p${i})${orNone(i)}) ${other}`);
        for (const i of lists) lines.push(`    if (!__estella_plain(p${i})${orNone(i)}) ${other}`);
        // Objects of their shape and nothing else, and arrays of only those: anything else runs as JS.
        const things = f.params.flatMap((p, i) => (isHost(p.type) ? [i] : []));
        for (const i of things) lines.push(`    if (!__estella_is_thing(p${i})${orNone(i)}) ${other}`);
        const objs = f.params.flatMap((p, i) => (p.type.k === 'obj' && !isHost(p.type) ? [{ i, shape: shapeOf(p.type)! }] : []));
        const olists = f.params.flatMap((p, i) => (p.type.k === 'list' && p.type.elem.k === 'obj' ? [{ i, shape: shapeOf(p.type)! }] : []));
        for (const o of objs) lines.push(`    if (!__estella_shaped(p${o.i}, ${o.shape})${orNone(o.i)}) ${other}`);
        for (const o of olists) lines.push(`    if (!__estella_shaped_list(p${o.i}, ${o.shape})${orNone(o.i)}) ${other}`);
        // Two of the typed arrays it holds that share bytes, and are not one, would be copied apart.
        const kept = f.params.flatMap((p, i) => (mayHoldBuf(p.type) ? [`p${i}`] : []));
        if (hasBufs && kept.length > 0) lines.push(`    if (__estella_apart([${kept.join(', ')}], [${arrays.map((a) => `p${a.i}`).join(', ')}])) ${other}`);
        f.params.forEach((p, i) => { if (p.type.k === 'mix' || p.type.k === 'map' || p.type.k === 'set' || anyList(p.type)) lines.push(`    if (!__estella_fits(p${i}, ${JSON.stringify(fieldKind(p.type))}, ${p.type.nil ?? 0}, new Set())) ${other}`); });
        const retShape = shapeOf(f.ret);
        const holding = objectsIn;
        if (!holding && (lists.length > 0 || f.ret.k === 'list')) lines.push('    const held = new Map();');
        if (holding) lines.push(`    const holding = new __estella_Held(${writtenBy(f.name)});`);
        for (const a of arrays) lines.push(`    const m${a.i} = __estella_enter(p${a.i});`);
        for (const i of texts) lines.push(`    const m${i} = __estella_text_in(p${i});`);
        for (const i of lists) lines.push(holding ? `    const m${i} = __estella_nlist_in(p${i}, holding);` : `    const m${i} = __estella_list_in(p${i}, held);`);
        for (const o of objs) lines.push(`    const m${o.i} = __estella_obj_in(p${o.i}, ${o.shape}, holding);`);
        for (const o of olists) lines.push(`    const m${o.i} = __estella_olist_in(p${o.i}, ${o.shape}, holding);`);
        for (const i of things) lines.push(`    const m${i} = __estella_thing_in(p${i});`);
        const only = (i: number): boolean => readOnly.get(f.name)?.has(i) ?? false;
        for (const b of bufs) lines.push(`    const m${b.i} = __estella_buf_in(p${b.i}, holding${only(b.i) ? ', true' : ''});`);
        for (const i of slists) lines.push(`    const m${i} = __estella_slist_in(p${i}, holding);`);
        f.params.forEach((p, i) => { if (anyList(p.type)) lines.push(`    const m${i} = __estella_alist_in(p${i}, ${JSON.stringify(fieldKind(p.type))}, holding);`); });
        f.params.forEach((p, i) => { if (p.type.k === 'map' || p.type.k === 'set') lines.push(`    const m${i} = __estella_table_in(p${i}, ${JSON.stringify(fieldKind(p.type))}, holding);`); });
        const inMemory = crossesInMemory(f);
        f.params.forEach((p, i) => { if (p.type.k === 'mix') lines.push(`    __estella_any_put(__estella_slots + ${8 * i}, p${i}, ${JSON.stringify(fieldKind(p.type))}, holding, false);`); else if (nilNumber(p.type)) lines.push(`    __estella_num_put(__estella_slots + ${8 * i}, p${i});`); });
        const args = f.params.flatMap((p, i) => (nilNumber(p.type) ? [] : p.type.k === 'array' ? `m${i}, p${i}.length`
            : p.type.k === 'bool' ? (p.type.nil ? `__estella_flag(p${i})` : `p${i} ? 1 : 0`)
            : p.type.k === 'string' || p.type.k === 'buf' || p.type.k === 'list' || p.type.k === 'obj' || p.type.k === 'map' || p.type.k === 'set' ? `m${i}` : `p${i}`));
        const call = `__estella_wasm.${inMemory ? inMemoryName(f.name) : f.name}(${[...(inMemory ? ['__estella_slots'] : []), ...args].join(', ')})`;
        // What the call answered, as JS: read before anything it holds is let go.
        const answer = anyList(f.ret) ? `__estella_alist_out(r >>> 0, ${JSON.stringify(fieldKind(f.ret))}, holding)` : f.ret.k === 'map' || f.ret.k === 'set' ? `__estella_table_out(r >>> 0, ${JSON.stringify(fieldKind(f.ret))}, holding)` : f.ret.k === 'mix' ? `__estella_any_out(${JSON.stringify(fieldKind(f.ret))}, holding)` : nilNumber(f.ret) ? '__estella_num_get(__estella_slots)'
            : f.ret.k === 'buf' ? `__estella_buf_out(r, holding, '${CTOR_OF[f.ret.elem]}')`
            : f.ret.k === 'bool' ? (f.ret.nil ? '__estella_flag_of(r)' : 'r !== 0') : f.ret.k === 'void' ? 'undefined'
            : f.ret.k === 'string' ? '__estella_text_out(r)'
                : f.ret.k === 'list' && f.ret.elem.k === 'obj' ? `__estella_olist_out(r, ${retShape}, holding)`
                : f.ret.k === 'list' && f.ret.elem.k === 'string' ? '__estella_slist_out(r, holding)'
                    : f.ret.k === 'list' ? (holding ? '__estella_nlist_out(r, holding)' : '__estella_list_out(r, held)')
                        : isHost(f.ret) ? '__estella_thing_out(r)' : f.ret.k === 'obj' ? `(holding.owned.push(r >>> 0), __estella_obj_of(r >>> 0, ${retShape}, holding))` : 'r';
        const body = throws
            ? ['const r = ' + call + ';', 'thrown = __estella_thrown();', `if (!thrown) answer = ${answer};`]
            : [`const r = ${call};`, `answer = ${answer};`];
        lines.push('    let answer;', ...(throws ? ['    let thrown = 0;'] : []));
        if (arrays.length === 0 && texts.length === 0 && lists.length === 0 && things.length === 0 && !holding) {
            lines.push(...body.map((l) => `    ${l}`));
        } else {
            lines.push('    try {', ...body.map((l) => `        ${l}`), '    } finally {');
            for (const a of arrays) lines.push(only(a.i) ? `        __estella_wasm.free(m${a.i});` : `        __estella_leave(p${a.i}, m${a.i});`);
            for (const i of texts) lines.push(`        __estella_wasm.es_str_drop(m${i});`);
            for (const i of things) lines.push(`        __estella_wasm.es_obj_drop(m${i});`);
            if (!holding && (lists.length > 0 || f.ret.k === 'list')) lines.push('        __estella_lists_back(held);');
            if (holding) lines.push('        __estella_objects_back(holding);');
            lines.push('    }');
        }
        // A throw in the C is JS's TypeError, after what the call wrote is back in the caller's objects.
        if (throws) lines.push('    if (thrown) throw thrown.value;');
        lines.push('    return answer;', '}');
        return lines.join('\n');
    });
    return `// GENERATED by @estella/compiler — do not edit.
// ${name}: the module in ${entry}, its compiled functions run as WebAssembly.
import * as __estella_js from '${entry}';
export * from '${entry}';

const __estella_url = new URL('./${name}.wasm', import.meta.url);
const __estella_bytes = globalThis.process?.versions?.node
    ? await (await import('node:fs/promises')).readFile(__estella_url)
    : await (await fetch(__estella_url)).arrayBuffer();
const __estella_module = await WebAssembly.compile(__estella_bytes);
// What a standalone module may import from its C library; nothing here calls one.
const __estella_imports = {};
for (const imp of WebAssembly.Module.imports(__estella_module)) {
    if (imp.kind !== 'function') continue;
    (__estella_imports[imp.module] ??= {})[imp.name] = imp.name.includes('exit')
        ? () => { throw new Error('${name}.wasm: ' + imp.name); }
        : () => 0;
}
${hosts.length > 0 ? `__estella_imports.estella_host = ${hostImports(hosts)};
` : ''}${cases ? `(__estella_imports.env ??= {}).es_js_case = (data, n, upper) => {
    const s = __estella_units(data >>> 1, n);
    return __estella_text_in(upper ? s.toUpperCase() : s.toLowerCase());
};
` : ''}${jsMath ? '// Math itself: an engine that knows its own functions calls no JS for them.\n__estella_imports.math = Math;\n' : ''}const __estella_wasm = (await WebAssembly.instantiate(__estella_module, __estella_imports)).exports;
__estella_wasm._initialize?.();

/** Whether two of the arrays share a byte: copied apart, they would no longer. */
function __estella_shared(...arrays) {
    for (let i = 0; i < arrays.length; i++) {
        for (let k = i + 1; k < arrays.length; k++) {
            const a = arrays[i], b = arrays[k];
            if (a.buffer === b.buffer && a.byteOffset < b.byteOffset + b.byteLength && b.byteOffset < a.byteOffset + a.byteLength) return true;
        }
    }
    return false;
}

/** An array's bytes, into wasm memory. */
function __estella_enter(a) {
    const at = __estella_wasm.malloc(Math.max(1, a.byteLength));
    new Uint8Array(__estella_wasm.memory.buffer, at, a.byteLength).set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength));
    return at;
}

/** Whether v is one of the two nothings \`which\` has: 1 undefined, 2 null. */
const __estella_none = (v, which) => (v === undefined && (which & 1) !== 0) || (v === null && (which & 2) !== 0);
/** undefined and null as the addresses the C holds them as (runtime/ref.h), and back: nothing below 17 is a value. */
const __estella_nil_at = (v) => (v === null ? 8 : 16);
const __estella_nil_of = (at) => (at === 8 ? null : undefined);
/** A boolean that may be nothing: 2 undefined, 3 null. */
const __estella_flag = (v) => (v === undefined ? 2 : v === null ? 3 : v ? 1 : 0);
const __estella_flag_of = (r) => (r === 2 ? undefined : r === 3 ? null : r !== 0);
/** A number in memory, undefined and null by the bits the C holds them as (runtime/nil.h). */
function __estella_num_put(at, v) {
    if (__estella_u32.length === 0) __estella_views();
    if (v === undefined || v === null) {
        __estella_u32[at >>> 2] = v === null ? 0xbaf : 0xbae;
        __estella_u32[(at >>> 2) + 1] = 0x7ff80000;
    } else __estella_f64[at >>> 3] = v;
}
function __estella_num_get(at) {
    if (__estella_u32.length === 0) __estella_views();
    const v = __estella_f64[at >>> 3];
    if (v === v || __estella_u32[(at >>> 2) + 1] !== 0x7ff80000) return v;
    const lo = __estella_u32[at >>> 2];
    return lo === 0xbaf ? null : lo === 0xbae ? undefined : v;
}
${fns.some(crossesInMemory) ? `const __estella_slots = __estella_wasm.malloc(${8 * SLOTS}) >>> 0;` : ''}

// Many units at once, where the host has them. Neither takes a lone surrogate as it is: such a string goes unit by unit.
const __estella_encoder = typeof TextEncoder === 'function' && TextEncoder.prototype.encodeInto ? new TextEncoder() : null;
const __estella_decoder = (() => { try { return new TextDecoder('utf-16le', { fatal: true, ignoreBOM: true }); } catch { return null; } })();

const __estella_text_undefined = __estella_wasm.es_str_undefined?.() >>> 0;
const __estella_text_null = __estella_wasm.es_str_null?.() >>> 0;
/** The memory by 16 and by 32 bits, and as doubles: memory that has grown leaves them empty, and they are made again. */
let __estella_f64 = new Float64Array(0);
let __estella_u16 = new Uint16Array(0);
let __estella_u32 = new Uint32Array(0);
function __estella_views() {
    __estella_f64 = new Float64Array(__estella_wasm.memory.buffer);
    __estella_u16 = new Uint16Array(__estella_wasm.memory.buffer);
    __estella_u32 = new Uint32Array(__estella_wasm.memory.buffer);
}

/** A JS string into wasm memory, by code unit: a lone surrogate stays one. */
function __estella_text_in(s) {
    if (s === undefined || s === null) return s === null ? __estella_text_null : __estella_text_undefined;
    const at = __estella_wasm.es_str_make(s.length);
    if (__estella_u32.length === 0) __estella_views();
    // Its head (runtime/ref.h es_str): the count, the length, where its units are.
    const data = __estella_u32[(at >>> 2) + 2];
    // Of ASCII alone it is a byte a unit: written into the second half of the units' room, and spread over it.
    if (__estella_encoder && s.length > 32) {
        const { read, written } = __estella_encoder.encodeInto(s, new Uint8Array(__estella_wasm.memory.buffer, data + s.length, s.length));
        if (read === s.length && written === s.length) { __estella_wasm.es_str_widen(at); return at; }
    }
    const u16 = __estella_u16;
    for (let i = 0, k = data >>> 1; i < s.length; i++, k++) u16[k] = s.charCodeAt(i);
    return at;
}

/** A string in wasm memory, read by code unit; undefined and null as themselves. */
function __estella_text_read(at) {
    at >>>= 0;
    if (at === __estella_text_undefined) return undefined;
    if (at === __estella_text_null) return null;
    if (__estella_u32.length === 0) __estella_views();
    return __estella_units(__estella_u32[(at >>> 2) + 2] >>> 1, __estella_u32[(at >>> 2) + 1]);
}

/** The n units from the k-th of the memory, as a string. */
function __estella_units(k, n) {
    if (__estella_u32.length === 0) __estella_views();
    const u16 = __estella_u16;
    let out = '';
    if (n <= 16) {
        for (let i = 0; i < n; i++) out += String.fromCharCode(u16[k + i]);
        return out;
    }
    if (__estella_decoder && n > 48) { try { return __estella_decoder.decode(u16.subarray(k, k + n)); } catch { /* A lone surrogate. */ } }
    for (let i = 0; i < n; i += 4096) out += String.fromCharCode.apply(null, u16.subarray(k + i, k + Math.min(n, i + 4096)));
    return out;
}

/** A string a function returned, read back by code unit and let go. */
function __estella_text_out(at) {
    const out = __estella_text_read(at);
    __estella_wasm.es_str_drop(at);
    return out;
}

/** Whether a is an array of numbers this layer can take: holes, but no other element and no other key. */
function __estella_plain(a) {
    if (!Array.isArray(a)) return false;
    let present = 0;
    for (let i = 0; i < a.length; i++) {
        if (!(i in a)) continue;
        if (typeof a[i] !== 'number') return false;
        present++;
    }
    return Object.keys(a).length === present;
}

/** A JS array into wasm memory, once however often it is passed: one array, one copy, as JS has one. */
function __estella_list_in(a, held) {
    if (a === undefined || a === null) return __estella_nil_at(a);
    const known = held.get(a);
    if (known !== undefined) return known;
    const at = __estella_wasm.es_list_alloc(a.length);
    const data = __estella_wasm.es_list_data(at) >>> 0;
    const f = new Float64Array(__estella_wasm.memory.buffer, data, a.length);
    const w = new Uint32Array(__estella_wasm.memory.buffer, data, a.length * 2);
    for (let i = 0; i < a.length; i++) {
        if (i in a) f[i] = a[i];
        else { w[2 * i] = ${HOLE_LO}; w[2 * i + 1] = ${HOLE_HI}; }
    }
    held.set(a, at);
    return at;
}

/** What an array in wasm memory holds, written into a JS array: its length, elements, holes and keys. */
function __estella_list_into(a, at) {
    const n = __estella_wasm.es_list_size(at);
    const data = __estella_wasm.es_list_data(at) >>> 0;
    const f = new Float64Array(__estella_wasm.memory.buffer, data, n);
    const w = new Uint32Array(__estella_wasm.memory.buffer, data, n * 2);
    a.length = n;
    for (let i = 0; i < n; i++) {
        if (w[2 * i] === ${HOLE_LO} && w[2 * i + 1] === ${HOLE_HI}) delete a[i];
        else a[i] = f[i];
    }
    const props = __estella_wasm.es_list_props(at);
    for (let j = 0; j < props; j++) a[__estella_wasm.es_list_prop_key(at, j)] = __estella_wasm.es_list_prop_value(at, j);
    return a;
}

/** An array a function returned: the caller's own array when it is one handed in, else a new one; let go. */
function __estella_list_out(at, held) {
    if (at <= 16) return __estella_nil_of(at);
    for (const [a, m] of held) {
        if (m === at) { __estella_wasm.es_list_drop(at); return a; }
    }
    const out = __estella_list_into(new Array(), at);
    __estella_wasm.es_list_drop(at);
    return out;
}

/** Each array handed in, back out into the caller's, and let go. */
function __estella_lists_back(held) {
    for (const [a, at] of held) {
        __estella_list_into(a, at);
        __estella_wasm.es_list_drop(at);
    }
}

/** Back out, so what the function wrote is in the caller's array. */
function __estella_leave(a, at) {
    new Uint8Array(a.buffer, a.byteOffset, a.byteLength).set(new Uint8Array(__estella_wasm.memory.buffer, at, a.byteLength));
    __estella_wasm.free(at);
}

${boxed.length > 0 || throws || hasBufs || hasTables || hasMix ? OBJECT_HELPERS : ''}
${hasBufs ? bufHelpers(name) : ''}
${hasMix ? MIX_HELPERS : ''}
${hasTables ? TABLE_HELPERS : ''}
${hosts.length > 0 ? hostHelpers([...structs.values()].filter((d) => d.boxed).findIndex((d) => d.host)) : ''}
${throwsValues ? errorHelpers([...structs.values()].find((d) => d.error)) : throws ? 'const __estella_error_taken = () => undefined;' : ''}
${boxed.length > 0 ? shapesText(shapes as unknown as Readonly<Record<string, ShapeEntry>>) : ''}

${functions.join('\n\n')}
`;
}

/** The imports `hosts` call, in turn: each asks JS what it says, and throws here what that throws. */
function hostImports(hosts: readonly EirFn[]): string {
    const lines = hosts.map((f, k) => {
        const args = f.params.map((p, i) => (isHostType(withNil(p.type, 0)) ? `__estella_thing(a${i})` : p.type.k === 'mix' ? `__estella_any_get(__estella_host_v + ${8 * i}, ${JSON.stringify({ m: p.type.of.map(scalarKind) })})`
            : inHostMemory(p.type) ? `__estella_num_get(__estella_host_v + ${8 * i})` : p.type.k === 'bool' ? `__estella_flag_of(a${i})` : p.type.k === 'string' ? `__estella_text_read(a${i})` : `a${i}`));
        const { op, name } = f.host!;
        const at = name === undefined ? '' : /^[A-Za-z_$][\w$]*$/.test(name) ? `.${name}` : `[${JSON.stringify(name)}]`;
        const [on, ...rest] = args;
        const asks = op === 'get' ? `${on}${name === undefined ? `[${rest[0]}]` : at}` : op === 'set' ? name === undefined ? `${on}[${rest[0]}] = ${rest[1]}` : `${on}${at} = ${rest[0]}`
            : op === 'call' ? `${on}${at}(${rest.join(', ')})` : op === 'apply' ? `(0, ${on})(${rest.join(', ')})` : op === 'module' ? `__estella_js${at}` : op === 'global' ? `globalThis${at}`
                : op === 'typeof' ? `typeof ${on}` : `Array.isArray(${on})`;
        const nil = f.ret.nil ?? 0;
        const what = JSON.stringify(name ?? op);
        // Held to its type: a value of another kind is one TypeScript was wrong about.
        const back = f.ret.k === 'void' ? `${asks};` : isHostType(withNil(f.ret, 0)) ? `return __estella_thing_from(${asks}, ${nil}, ${what});`
            : f.ret.k === 'mix' ? `const v = ${asks}; if (!${JSON.stringify(f.ret.of.map((t) => typeOfs[t.k]))}.includes(typeof v) && !__estella_none(v, ${nil})) __estella_unlike(v, ${what}); __estella_any_put(__estella_host_v, v, ${JSON.stringify({ m: f.ret.of.map(scalarKind) })}, null, true);`
                : `const v = ${asks}; if (typeof v !== '${typeOfs[f.ret.k]!}'${nil ? ` && !__estella_none(v, ${nil})` : ''}) __estella_unlike(v, ${what}); ${inHostMemory(f.ret) ? '__estella_num_put(__estella_host_v, v);' : f.ret.k === 'bool' ? 'return __estella_flag(v);' : f.ret.k === 'string' ? 'return __estella_text_in(v);' : 'return v;'}`;
        const params = f.params.flatMap((p, i) => (inHostMemory(p.type) ? [] : [`a${i}`]));
        return `    h${k}: (${params.join(', ')}) => { try { ${back} } catch (e) { __estella_threw(e); return 0; } },`;
    });
    return `{\n    gone: (id) => __estella_thing_gone(id),\n${lines.join('\n')}\n}`;
}
const typeOfs: Readonly<Record<string, string>> = { f64: 'number', bool: 'boolean', string: 'string' };
const scalarKind = (t: EirType): string => (t.k === 'f64' ? 'n' : t.k === 'bool' ? 'b' : 's');

/** The wrapper's half of the objects JS holds: `kind` is the place of what stands for one among the shapes. */
function hostHelpers(kind: number): string {
    return `/** The objects compiled code has something standing for, by number; and where that is, for each: one for one, so two are the same where they are. */
const __estella_things = [];
const __estella_things_free = [];
const __estella_things_at = new Map();
const __estella_host_v = __estella_wasm.es_host_slots() >>> 0;
const __estella_is_thing = (v) => (typeof v === 'object' && v !== null) || typeof v === 'function' || typeof v === 'symbol';
const __estella_thing = (id) => (id >= 0 ? __estella_things[id] : id === -1 ? undefined : null);
function __estella_thing_in(v) {
    if (v === undefined || v === null) return __estella_nil_at(v);
    const known = __estella_things_at.get(v);
    if (known !== undefined) { new Uint32Array(__estella_wasm.memory.buffer, known, 1)[0]++; return known; }
    const at = __estella_wasm.es_obj_new(1, ${kind}) >>> 0;
    const id = __estella_things_free.length > 0 ? __estella_things_free.pop() : __estella_things.length;
    __estella_things[id] = v;
    __estella_things_at.set(v, at);
    new Float64Array(__estella_wasm.memory.buffer, at + 16, 1)[0] = id;
    return at;
}
const __estella_thing_of = (at) => (at <= 16 ? __estella_nil_of(at) : __estella_things[new Float64Array(__estella_wasm.memory.buffer, at + 16, 1)[0]]);
/** One a call answered, which it let go of. */
function __estella_thing_out(r) {
    const v = __estella_thing_of(r >>> 0);
    __estella_wasm.es_obj_drop(r);
    return v;
}
function __estella_thing_gone(id) {
    __estella_things_at.delete(__estella_things[id]);
    __estella_things[id] = undefined;
    __estella_things_free.push(id);
}
function __estella_unlike(v, name) { throw new TypeError(\`\${name} is a \${v === null ? 'null' : typeof v}, which is not what its type says\`); }
function __estella_thing_from(v, nil, name) {
    if (!__estella_is_thing(v) && !__estella_none(v, nil)) __estella_unlike(v, name);
    return __estella_thing_in(v);
}
/** What JS threw, thrown in the module: an Error that keeps it, or a number, a string or a boolean as it is. */
function __estella_threw(e) {
    if (!__estella_is_thing(e) || typeof e === 'symbol') {
        __estella_any_put(__estella_host_v, e, { m: ['n', 'b', 's'] }, null, true);
        __estella_wasm.es_host_throw_any(__estella_host_v);
        return;
    }
    const cls = ['TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError', 'Error'].find((c) => e instanceof globalThis[c]) ?? '';
    const texts = [cls, String(e.name), String(e.message)].map(__estella_text_in);
    const own = __estella_thing_in(e);
    const at = __estella_wasm.es_host_error(...texts, own) >>> 0;
    const kind = __estella_errors.findIndex((c, k) => k > 0 && c && e.constructor === __estella_js[c]);
    if (kind > 0) {
        __estella_num_put(at + 40, kind);
        for (const [n, k, j] of __estella_error_fields) {
            const slot = at + 16 + 8 * j;
            if (k === 'n') __estella_num_put(slot, e[n]);
            else if (k === 'b') new Int32Array(__estella_wasm.memory.buffer, slot, 2).set([__estella_flag(e[n]), 0]);
            else { const s = __estella_text_in(e[n]); __estella_wasm.es_obj_put_str(at, j, s); __estella_wasm.es_str_drop(s); }
        }
    }
    texts.forEach((s) => __estella_wasm.es_str_drop(s));
    __estella_wasm.es_obj_drop(own);
    __estella_wasm.es_host_throw(at);
}`;
}

/** The fields of the module's own errors that cross, numbers, booleans and strings, each by its place in the shape. */
function errorFields(error: StructDef | undefined): (readonly [string, string, number])[] {
    return (error?.errors ? error.fields : []).flatMap(([n, t], k): (readonly [string, string, number])[] => {
        const kind = t.k === 'f64' ? 'n' : t.k === 'bool' ? 'b' : t.k === 'string' ? 's' : null;
        return kind && k > 3 && !n.startsWith('#') ? [[n, kind, k]] : [];
    });
}

/** The wrapper's half of what the module throws of its own. */
const errorHelpers = (error: StructDef | undefined, kept = error?.fields.findIndex(([n]) => n === HOST_ERROR) ?? -1): string => `/** The module's own classes of error, as they are exported, by number from 1; and their fields. */
const __estella_errors = ${JSON.stringify([null, ...(error?.errors ?? [])])};
const __estella_error_fields = ${JSON.stringify(errorFields(error))};
const __estella_thrown_at = __estella_wasm.malloc(8) >>> 0;

/** What the module threw, as JS has it: an Error of its class, or the value. */
function __estella_error_taken() {
    __estella_wasm.es_thrown_take(__estella_thrown_at);
    const [lo, hi] = new Uint32Array(__estella_wasm.memory.buffer, __estella_thrown_at, 2);
    const tag = hi >>> 16;
    let out;
    if (tag === 0xfff9) {
        // Its class, its name and its message, eight bytes each after the head.
        ${kept < 0 ? '' : `// What JS threw is given back as it was.
        const was = new Uint32Array(__estella_wasm.memory.buffer, lo + ${16 + 8 * kept}, 1)[0];
        if (was > 16) { const own = __estella_thing_of(was); __estella_wasm.es_any_drop(__estella_thrown_at); return own; }
        `}const [cls, , name, , message] = new Uint32Array(__estella_wasm.memory.buffer, lo + 16, 5);
        out = new globalThis[__estella_text_read(cls)](__estella_text_read(message));
        const named = __estella_text_read(name);
        if (out.name !== named) out.name = named;
        const kind = __estella_errors.length > 1 ? __estella_num_get(lo + 40) : 0;
        if (kind > 0) {
            // One of a class nothing outside can name is the library's error it extends.
            if (__estella_errors[kind]) Object.setPrototypeOf(out, __estella_js[__estella_errors[kind]].prototype);
            for (const [n, k, j] of __estella_error_fields) {
                const slot = lo + 16 + 8 * j;
                const v = k === 'n' ? __estella_num_get(slot) : k === 'b' ? __estella_flag_of(new Int32Array(__estella_wasm.memory.buffer, slot, 1)[0]) : __estella_text_read(new Uint32Array(__estella_wasm.memory.buffer, slot, 1)[0]);
                if (v !== undefined) out[n] = v;
            }
        }
    } else {
        out = tag === 0x7ff9 ? undefined : tag === 0x7ffa ? null : tag === 0x7ffb ? lo === 1 : tag === 0x7ffc ? __estella_text_read(lo)
            : new Float64Array(__estella_wasm.memory.buffer, __estella_thrown_at, 1)[0];
    }
    __estella_wasm.es_any_drop(__estella_thrown_at);
    return out;
}
`;

/** The wrapper's half of Sets, Maps and tables: `T` its C, `c` which of them, `k` and `v` its keys' and values' kinds, `kn` and `nil` their nothing. */
const TABLE_HELPERS = `/** An entry on its way: its key, and its value eight bytes on. */
const __estella_pair = __estella_wasm.malloc(16) >>> 0;

/** Whether o is a Set or a Map of k's kind, or a plain object of nothing but such entries. */
function __estella_tabled(o, k, seen) {
    if (typeof o !== 'object' || o === null || !Object.isExtensible(o)) return false;
    if (seen.has(o)) return true;
    const proto = Object.getPrototypeOf(o);
    if (k.c !== 't') {
        if (proto !== (k.c === 'set' ? Set : Map).prototype || Reflect.ownKeys(o).length > 0) return false;
        seen.add(o);
        if (k.c === 'set') return [...o].every((x) => __estella_fits(x, k.k, k.kn, seen));
        return [...o].every(([x, v]) => __estella_fits(x, k.k, k.kn, seen) && __estella_fits(v, k.v, k.nil, seen));
    }
    if (proto !== Object.prototype && proto !== null) return false;
    seen.add(o);
    const names = Reflect.ownKeys(o);
    return names.every((n) => {
        const d = Object.getOwnPropertyDescriptor(o, n);
        return typeof n === 'string' && n !== '__proto__' && (k.k === 's' || String(Number(n)) === n)
            && 'value' in d && d.writable && d.enumerable && d.configurable && __estella_fits(d.value, k.v, k.nil, seen);
    });
}

function __estella_table_in(o, k, held) {
    if (o === undefined || o === null) return __estella_nil_at(o);
    const known = held.tables.get(o);
    if (known !== undefined) return known.at;
    const at = __estella_wasm[\`\${k.T}_make\`]() >>> 0;
    held.tables.set(o, { at, k });
    held.note(at, o);
    const put = __estella_wasm[\`\${k.T}_put\`];
    const entries = k.c === 'set' ? [...o].map((x) => [x]) : k.c === 'map' ? [...o] : Object.entries(o).map(([n, v]) => [k.k === 's' ? n : Number(n), v]);
    for (const [x, v] of entries) {
        // Each made before either is written: one holding a table puts its own entries on the way.
        const key = __estella_made(x, k.k, held), value = k.v === undefined ? null : __estella_made(v, k.v, held);
        __estella_give(__estella_pair, x, key, k.k, held);
        if (value !== null) __estella_give(__estella_pair + 8, v, value, k.v, held);
        put(at, __estella_pair);
    }
    return at;
}

/** v of kind k in wasm memory: its address, or 0 for one held as itself. */
function __estella_made(v, kind, held) {
    if (kind === 'n' || kind === 'b') return 0;
    if (kind.m) { if (typeof v === 'object' && v !== null) __estella_made(v, __estella_any_kind(v, kind), held); return 0; }
    if (kind === 's') { const at = __estella_text_in(v); held.texts.push(at); return at; }
    return kind === 'l' ? __estella_nlist_in(v, held) : kind === 'S' ? __estella_slist_in(v, held) : kind.A ? __estella_alist_in(v, kind, held) : kind.T ? __estella_table_in(v, kind, held)
        : kind.b ? __estella_buf_in(v, held) : kind.o ? __estella_obj_in(v, __estella_shapes[kind.o], held) : __estella_olist_in(v, __estella_shapes[kind.L], held);
}

/** v written at slot, lent: \`at\` is where __estella_made put it. */
function __estella_give(slot, v, at, kind, held) {
    if (kind === 'n') __estella_num_put(slot, v);
    else if (kind === 'b') new Int32Array(__estella_wasm.memory.buffer, slot, 1)[0] = __estella_flag(v);
    else if (kind.m) __estella_any_put(slot, v, kind, held, false);
    else new Uint32Array(__estella_wasm.memory.buffer, slot, 1)[0] = at;
}

/** What is at slot, of kind k. */
function __estella_taken(slot, kind, held) {
    if (kind === 'n') return __estella_num_get(slot);
    if (kind.m) return __estella_any_get(slot, kind, held);
    const p = new Uint32Array(__estella_wasm.memory.buffer, slot, 1)[0];
    return kind === 'b' ? __estella_flag_of(p) : kind === 's' ? __estella_text_read(p) : kind === 'l' ? __estella_nlist_of(p, held) : kind === 'S' ? __estella_slist_of(p, held)
        : kind.A ? __estella_alist_of(p, kind, held) : kind.T ? __estella_table_of(p, kind, held) : kind.b ? __estella_buf_of(p, held, kind.b)
            : kind.o ? __estella_obj_of(p, __estella_shapes[kind.o], held) : __estella_olist_of(p, __estella_shapes[kind.L], held);
}

/** o given the entries the collection at \`at\` has, in the order it had them added. */
function __estella_table_into(o, at, k, held) {
    const read = __estella_wasm[\`\${k.T}_read\`];
    const entries = [];
    for (let i = 0; ; i++) {
        const state = read(at, i, __estella_pair);
        if (state === 0) break;
        if (state === 2) continue;
        // The value's bits before the key is read, which may read a table of its own.
        const bits = new Uint32Array(__estella_wasm.memory.buffer, __estella_pair, 4).slice();
        const x = __estella_taken(__estella_pair, k.k, held);
        new Uint32Array(__estella_wasm.memory.buffer, __estella_pair, 4).set(bits);
        entries.push([x, k.v === undefined ? undefined : __estella_taken(__estella_pair + 8, k.v, held)]);
    }
    if (k.c === 'set') { o.clear(); for (const [x] of entries) o.add(x); return; }
    if (k.c === 'map') { o.clear(); for (const [x, v] of entries) o.set(x, v); return; }
    const now = new Set(entries.map(([n]) => String(n)));
    for (const n of Object.keys(o)) if (!now.has(n)) delete o[n];
    // One deleted and given again has moved to the end.
    const wanted = Object.keys(Object.fromEntries(entries));
    const kept = Object.keys(o);
    if (kept.some((n, i) => wanted[i] !== n)) for (const n of kept) delete o[n];
    for (const [n, v] of entries) o[n] = v;
}

function __estella_table_of(at, k, held) {
    if (at <= 16) return __estella_nil_of(at);
    const known = held.known(at);
    if (known !== undefined) return known;
    const o = k.c === 'set' ? new Set() : k.c === 'map' ? new Map() : {};
    held.note(at, o);
    __estella_table_into(o, at, k, held);
    return o;
}

/** A table a function returned: its count let go once every value is read. */
function __estella_table_out(at, k, held) {
    if (at > 16) held.tablesMade.push({ at, k });
    return __estella_table_of(at, k, held);
}
`;

/** The wrapper's half of values of one of several types: the bits the C holds them as (runtime/any.h), the kinds a place may hold in turn. */
const MIX_HELPERS = `const __estella_any_tags = { l: 0x7ffd, L: 0x7ffe, S: 0x7fff, o: 0xfff9, b: 0xfffa, A: 0xfffb, T: 0xfffc };

/** Which kind of k's v is. */
function __estella_any_kind(v, k) { return k.m.find((x) => __estella_fits(v, x, 0, new Set())); }

/** v written at slot; \`own\` where the place holds a count of it, rather than the call. */
function __estella_any_put(slot, v, k, held, own) {
    const bits = (lo, tag) => new Uint32Array(__estella_wasm.memory.buffer, slot, 2).set([lo, tag * 65536]);
    if (v === undefined || v === null) return bits(0, v === null ? 0x7ffa : 0x7ff9);
    if (typeof v === 'number') return v !== v ? bits(0, 0x7ff8) : void (new Float64Array(__estella_wasm.memory.buffer, slot, 1)[0] = v);
    if (typeof v === 'boolean') return bits(v ? 1 : 0, 0x7ffb);
    if (typeof v === 'string') {
        const at = __estella_text_in(v) >>> 0;
        if (!own) held.texts.push(at);
        return bits(at, 0x7ffc);
    }
    const x = __estella_any_kind(v, k);
    const [at, tag] = x.A ? [__estella_alist_in(v, x, held), 'A'] : x.T ? [__estella_table_in(v, x, held), 'T'] : x === 'l' ? [__estella_nlist_in(v, held), 'l'] : x === 'S' ? [__estella_slist_in(v, held), 'S'] : x.b ? [__estella_buf_in(v, held), 'b']
        : x.o ? [__estella_obj_in(v, __estella_shapes[x.o], held), 'o'] : [__estella_olist_in(v, __estella_shapes[x.L], held), 'L'];
    bits(at >>> 0, __estella_any_tags[tag]);
    if (own) __estella_wasm.es_any_hold(slot);
}

function __estella_any_get(slot, k, held) {
    const [lo, hi] = new Uint32Array(__estella_wasm.memory.buffer, slot, 2);
    switch (hi >>> 16) {
        case 0x7ff9: return undefined;
        case 0x7ffa: return null;
        case 0x7ffb: return lo === 1;
        case 0x7ffc: return __estella_text_read(lo);
        case 0x7ffd: return __estella_nlist_of(lo, held);
        case 0x7ffe: return __estella_olist_of(lo, __estella_shapes[k.m.find((x) => x.L).L], held);
        case 0x7fff: return __estella_slist_of(lo, held);
        case 0xfff9: return __estella_obj_of(lo, __estella_shapes[k.m.find((x) => x.o).o], held);
        case 0xfffa: return __estella_buf_of(lo, held, k.m.find((x) => x.b).b);
        case 0xfffb: return __estella_alist_of(lo, k.m.find((x) => x.A), held);
        case 0xfffc: return __estella_table_of(lo, k.m.find((x) => x.T), held);
        default: return new Float64Array(__estella_wasm.memory.buffer, slot, 1)[0];
    }
}

/** Whether a is an array of nothing but \`A\`'s kind: holes, but no key that is no index. */
function __estella_any_list(a, k, seen) {
    if (!Array.isArray(a) || !Object.isExtensible(a)) return false;
    if (seen.has(a)) return true;
    seen.add(a);
    let present = 0;
    for (let i = 0; i < a.length; i++) {
        if (!(i in a)) continue;
        if (!__estella_fits(a[i], k.A, k.nil, seen)) return false;
        present++;
    }
    return Object.keys(a).length === present;
}

function __estella_alist_in(a, k, held) {
    if (a === undefined || a === null) return __estella_nil_at(a);
    const known = held.alists.get(a);
    if (known !== undefined) return known.at;
    const at = __estella_wasm.es_alist_alloc(a.length) >>> 0;
    held.alists.set(a, { at, k });
    held.note(at, a);
    for (let i = 0; i < a.length; i++) if (i in a) __estella_any_put((__estella_wasm.es_alist_data(at) >>> 0) + 8 * i, a[i], k.A, held, true);
    return at;
}

function __estella_alist_into(a, at, k, held) {
    const n = __estella_wasm.es_alist_size(at);
    a.length = n;
    for (let i = 0; i < n; i++) {
        const slot = (__estella_wasm.es_alist_data(at) >>> 0) + 8 * i;
        const [lo, hi] = new Uint32Array(__estella_wasm.memory.buffer, slot, 2);
        if (hi >>> 16 === 0x7ff9 && lo === 1) delete a[i]; else a[i] = __estella_any_get(slot, k.A, held);
    }
    const props = __estella_wasm.es_alist_props(at);
    for (let j = 0; j < props; j++) a[__estella_wasm.es_alist_prop_key(at, j)] = __estella_any_get(__estella_wasm.es_alist_prop_at(at, j) >>> 0, k.A, held);
}

function __estella_alist_of(at, k, held) {
    if (at <= 16) return __estella_nil_of(at);
    const known = held.known(at);
    if (known !== undefined) return known;
    const a = [];
    held.note(at, a);
    __estella_alist_into(a, at, k, held);
    return a;
}

/** An array a function returned: its count let go once every element is read. */
function __estella_alist_out(at, k, held) {
    if (at > 16) held.alistsMade.push(at);
    return __estella_alist_of(at, k, held);
}

/** What a function returned in the first slot, its count let go once it is read. */
function __estella_any_out(k, held) {
    const v = __estella_any_get(__estella_slots, k, held);
    __estella_wasm.es_any_drop(__estella_slots);
    return v;
}
`;

/** The wrapper's half of typed arrays held by reference: copied in once each, written back, one made in C a new one. */
const bufHelpers = (name: string): string => `const __estella_buf_kinds = ['Float64Array', 'Float32Array', 'Int32Array', 'Uint32Array', 'Int16Array', 'Uint16Array', 'Int8Array', 'Uint8Array', 'Uint8ClampedArray'];

/** Whether two of the typed arrays \`held\` holds, at any depth, or one and an array handed over apart, share a byte. */
function __estella_apart(held, apart) {
    const all = new Set(), seen = new Set();
    const walk = (v) => {
        if (typeof v !== 'object' || v === null || seen.has(v)) return;
        seen.add(v);
        if (ArrayBuffer.isView(v)) all.add(v);
        else if (v instanceof Set || v instanceof Map) v.forEach((x, n) => { walk(x); walk(n); });
        else for (const x of Object.values(v)) walk(x);
    };
    held.forEach(walk);
    return all.size + apart.length > 1 && __estella_shared(...all, ...apart);
}

function __estella_buf_in(a, held, read) {
    if (a === undefined || a === null) return __estella_nil_at(a);
    const known = held.bufs.get(a);
    // Held once to be written, it is copied back, however else it is held.
    if (!read) held.read.delete(a);
    if (known !== undefined) return known;
    if (read) held.read.add(a);
    const at = __estella_wasm.es_buf_make(__estella_buf_kinds.findIndex((k) => a instanceof globalThis[k]), a.length) >>> 0;
    if (!at) throw new Error('${name}: no memory for a typed array');
    held.bufs.set(a, at);
    held.note(at, a);
    new Uint8Array(__estella_wasm.memory.buffer, __estella_wasm.es_buf_data(at) >>> 0, a.byteLength).set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength));
    return at;
}

function __estella_buf_into(a, at) {
    new Uint8Array(a.buffer, a.byteOffset, a.byteLength).set(new Uint8Array(__estella_wasm.memory.buffer, __estella_wasm.es_buf_data(at) >>> 0, a.byteLength));
}

/** The typed array an address is: the caller's own, a part of one, else one made for it once. */
function __estella_buf_of(at, held, kind) {
    if (at <= 16) return __estella_nil_of(at);
    const known = held.known(at);
    if (known !== undefined) return known;
    const T = globalThis[kind];
    const owner = __estella_wasm.es_buf_owner(at) >>> 0;
    const n = __estella_wasm.es_buf_length(at) >>> 0;
    let a;
    if (owner) {
        const whole = __estella_buf_of(owner, held, kind);
        a = new T(whole.buffer, whole.byteOffset + ((__estella_wasm.es_buf_data(at) >>> 0) - (__estella_wasm.es_buf_data(owner) >>> 0)), n);
    } else {
        // One copy, where a new array and a set would write it twice.
        a = new T(__estella_wasm.memory.buffer.slice(__estella_wasm.es_buf_data(at) >>> 0, (__estella_wasm.es_buf_data(at) >>> 0) + n * T.BYTES_PER_ELEMENT));
    }
    held.note(at, a);
    return a;
}

/** A typed array a function returned, its count let go with the rest. */
function __estella_buf_out(at, held, kind) {
    if ((at >>> 0) > 16) held.made.push(['b', at >>> 0]);
    return __estella_buf_of(at >>> 0, held, kind);
}
`;

/** The wrapper's half of objects held by reference: checked, copied in once each, written back, let go. */
const OBJECT_HELPERS = `/** Whether v is what a field of kind k may hold: a number, a boolean, an array, an object of its shape. */
function __estella_fits(v, k, nil, seen) {
    if (__estella_none(v, nil)) return true;
    // Of two kinds of array an empty one is of neither: JS takes it.
    if (k.m && Array.isArray(v) && Object.keys(v).length === 0 && k.m.filter((x) => x === 'l' || x === 'S' || x.L || x.A).length > 1) return false;
    if (k.m) return v !== undefined && k.m.some((x) => __estella_fits(v, x, 0, seen));
    if (k === 'n') return typeof v === 'number';
    if (k === 'b') return typeof v === 'boolean';
    if (k === 's') return typeof v === 'string';
    if (k === 'l') return __estella_plain(v);
    if (k === 'S') return __estella_text_list(v);
    if (k.b) return v instanceof globalThis[k.b];
    if (k.A) return __estella_any_list(v, k, seen);
    if (k.T) return __estella_tabled(v, k, seen);
    if (k.o) return __estella_shaped(v, __estella_shapes[k.o], seen);
    return __estella_shaped_list(v, __estella_shapes[k.L], seen);
}

/** Whether o is an object this layer lays out as \`shape\`: undefined, or its fields and no others, each what it holds;
    one that may be undefined may be absent. */
function __estella_shaped(o, shape, seen = new Set()) {
    if (o === undefined) return true;
    // One of numbers alone is looked at again rather than remembered.
    if (shape.flat) return shape.fits(o, seen);
    if (seen.has(o)) return true;
    if (shape.fits) { seen.add(o); return shape.fits(o, seen); }
    if (typeof o !== 'object' || o === null || Object.getPrototypeOf(o) !== (shape.tuple ? Array.prototype : Object.prototype)) return false;
    if (shape.tuple && o.length !== shape.fields.length) return false;
    seen.add(o);
    const member = shape.members ? __estella_member(o, shape) : null;
    if (shape.members && !member) return false;
    let present = 0;
    for (const [n, shared, nil] of shape.fields) {
        const own = member ? __estella_kept(member, n) : n;
        if (own === null) continue;
        const k = member?.kinds?.[own] ?? shared;
        const d = Object.getOwnPropertyDescriptor(o, own);
        if (!d && (nil & 1)) continue;
        if (!d || !('value' in d) || !d.writable || !__estella_fits(d.value, k, nil, seen)) return false;
        present++;
    }
    return Object.keys(o).length === present;
}

/** The field of a member its shape keeps in \`slot\`, or null where it has none there. */
const __estella_kept = (m, slot) => (m.slots ? m.fields.find((n) => (m.slots[n] ?? n) === slot) ?? null : m.fields.includes(slot) ? slot : null);

/** Which of the types a shape stands for an object is of: by its tags and the fields it has, or undefined. */
function __estella_member(o, shape) {
    const keys = Object.keys(o);
    return shape.members.find((m) => Object.entries(m.tags).every(([n, v]) => o[n] === v)
        && keys.every((n) => m.fields.includes(n)) && m.fields.every((n) => n in o || m.optional.includes(n)));
}

/** Whether a is an array of such objects: holes and undefined, but no other element and no other key. */
function __estella_shaped_list(a, shape, seen = new Set()) {
    if (!Array.isArray(a)) return false;
    if (seen.has(a)) return true;
    seen.add(a);
    let present = 0;
    for (let i = 0; i < a.length; i++) {
        if (!(i in a)) continue;
        if (!__estella_shaped(a[i], shape, seen)) return false;
        present++;
    }
    return Object.keys(a).length === present;
}

/** Whether a is an array of strings this layer can take: holes and undefined, but no other element and no other key. */
function __estella_text_list(a) {
    if (!Array.isArray(a)) return false;
    let present = 0;
    for (let i = 0; i < a.length; i++) {
        if (!(i in a)) continue;
        if (a[i] !== undefined && typeof a[i] !== 'string') return false;
        present++;
    }
    return Object.keys(a).length === present;
}

/** What a call holds, each JS object and array once, both ways round, and what it must let go of. */
class __estella_Held {
    constructor(written) {
        this.written = written;
        /** Each address with the JS it is, one after the other; and by address, once one is looked for. */
        this.order = [];
        this.at = null;
        /** Each object handed in, its address and its shape. */
        this.entries = [];
        this.made = [];
        this.owned = [];
        this.texts = [];
        this.tablesMade = [];
        this.alistsMade = [];
    }
    note(at, x) { if (this.at) this.at.set(at, x); else this.order.push(at, x); }
    known(at) {
        if (!this.at) { this.at = new Map(); for (let i = 0; i < this.order.length; i += 2) this.at.set(this.order[i], this.order[i + 1]); }
        return this.at.get(at);
    }
    get objects() { return this._objects ??= new Map(); }
    get bufs() { return this._bufs ??= new Map(); }
    get read() { return this._read ??= new Set(); }
    get nlists() { return this._nlists ??= new Map(); }
    get olists() { return this._olists ??= new Map(); }
    get slists() { return this._slists ??= new Map(); }
    get listShapes() { return this._listShapes ??= new Map(); }
    get tables() { return this._tables ??= new Map(); }
    get alists() { return this._alists ??= new Map(); }
}

/** A JS array of strings into wasm memory, once however often it is held. */
function __estella_slist_in(a, held) {
    if (a === undefined || a === null) return __estella_nil_at(a);
    const known = held.slists.get(a);
    if (known !== undefined) return known;
    const at = __estella_wasm.es_slist_alloc(a.length) >>> 0;
    held.slists.set(a, at);
    held.note(at, a);
    for (let i = 0; i < a.length; i++) {
        if (!(i in a)) continue;
        const str = __estella_text_in(a[i]);
        __estella_wasm.es_slist_put(at, i, str);
        __estella_wasm.es_str_drop(str);
    }
    return at;
}

/** What an array of strings in wasm memory holds, written into a JS array. */
function __estella_slist_into(a, at) {
    const n = __estella_wasm.es_slist_size(at);
    const slots = Array.from(new Uint32Array(__estella_wasm.memory.buffer, __estella_wasm.es_slist_data(at) >>> 0, n));
    a.length = n;
    for (let i = 0; i < n; i++) {
        if (slots[i] === 0) delete a[i];
        else a[i] = __estella_text_read(slots[i]);
    }
    const props = __estella_wasm.es_slist_props(at);
    for (let j = 0; j < props; j++) a[__estella_wasm.es_slist_prop_key(at, j)] = __estella_text_read(__estella_wasm.es_slist_prop_value(at, j) >>> 0);
    return a;
}

/** The JS array of strings an address is: the caller's own, else one made for it once. */
function __estella_slist_of(at, held) {
    if (at <= 16) return __estella_nil_of(at);
    const known = held.known(at);
    if (known !== undefined) return known;
    const a = [];
    held.note(at, a);
    return __estella_slist_into(a, at);
}

/** An array of strings a function returned, its count let go with the rest. */
function __estella_slist_out(at, held) {
    held.made.push(['s', at >>> 0]);
    return __estella_slist_of(at >>> 0, held);
}

/** A JS object into wasm memory, once however often it is held; what its fields hold, in turn. */
function __estella_field_in(at, j, k, v, held) {
    const slot = at + 16 + 8 * j;
    if (k.m) __estella_any_put(slot, v, k, held, true);
    else if (k === 'n') __estella_num_put(slot, v);
    else if (k === 'b') { if (__estella_u32.length === 0) __estella_views(); __estella_u32[slot >>> 2] = __estella_flag(v); __estella_u32[(slot >>> 2) + 1] = 0; }
    else if (k === 's') { const str = __estella_text_in(v); __estella_wasm.es_obj_put_str(at, j, str); __estella_wasm.es_str_drop(str); }
    else if (k === 'l') __estella_wasm.es_obj_put_list(at, j, __estella_nlist_in(v, held));
    else if (k === 'S') __estella_wasm.es_obj_put_slist(at, j, __estella_slist_in(v, held));
    else if (k.A) __estella_wasm.es_obj_put_alist(at, j, __estella_alist_in(v, k, held));
    else if (k.T) __estella_wasm[\`\${k.T}_give\`](at, j, __estella_table_in(v, k, held));
    else if (k.b) __estella_wasm.es_obj_put_buf(at, j, __estella_buf_in(v, held));
    else if (k.o) __estella_wasm.es_obj_put_obj(at, j, __estella_obj_in(v, __estella_shapes[k.o], held));
    else __estella_wasm.es_obj_put_olist(at, j, __estella_olist_in(v, __estella_shapes[k.L], held));
}

/** An object into wasm memory, once however often it is held. */
function __estella_obj_in(o, shape, held) {
    if (o === undefined || o === null) return __estella_nil_at(o);
    const known = held.objects.get(o);
    if (known !== undefined) return known;
    const at = __estella_wasm.es_obj_new(shape.fields.length, shape.kind) >>> 0;
    held.objects.set(o, at);
    held.entries.push(o, at, shape);
    held.note(at, o);
    if (shape.put) {
        if (__estella_u32.length === 0) __estella_views();
        shape.put(o, at, held);
        return at;
    }
    const member = shape.members ? __estella_member(o, shape) : null;
    for (let j = 0; j < shape.fields.length; j++) {
        const [n, shared] = shape.fields[j];
        // An empty array says nothing of what it would hold: its own type does.
        const own = member ? __estella_kept(member, n) : n;
        const k = member?.kinds?.[own] ?? shared;
        if (k === 'k') __estella_num_put(at + 16 + 8 * j, shape.members.indexOf(member));
        else __estella_field_in(at, j, k, own === null ? undefined : o[own], held);
    }
    return at;
}

/** What field j of the object at \`at\` holds, as JS. */
function __estella_field_of(at, j, k, held) {
    const slot = at + 16 + 8 * j;
    if (k.m) return __estella_any_get(slot, k, held);
    if (k === 'n') return __estella_num_get(slot);
    if (__estella_u32.length === 0) __estella_views();
    const p = __estella_u32[slot >>> 2];
    if (k === 'b') return __estella_flag_of(p);
    return k.A ? __estella_alist_of(p, k, held) : k.T ? __estella_table_of(p, k, held) : k.b ? __estella_buf_of(p, held, k.b) : k === 's' ? __estella_text_read(p) : k === 'S' ? __estella_slist_of(p, held) : k === 'l' ? __estella_nlist_of(p, held) : k.o ? __estella_obj_of(p, __estella_shapes[k.o], held)
        : __estella_olist_of(p, __estella_shapes[k.L], held);
}

/** An object's fields in wasm memory, into a JS object: what they hold as the JS each is. */
function __estella_obj_read(o, at, shape, held, bits = -1) {
    if (shape.get) {
        if (__estella_u32.length === 0) __estella_views();
        shape.get(o, at, held, bits);
        return o;
    }
    const member = shape.members ? shape.members[__estella_num_get(at + 16)] : null;
    for (let j = 0; j < shape.fields.length; j++) {
        if (!(bits & (j < 31 ? 1 << j : -1))) continue;
        const [slotted, k, , opt] = shape.fields[j];
        const n = member ? __estella_kept(member, slotted) : slotted;
        if (n === null) continue;
        const v = __estella_field_of(at, j, k, held);
        // A field that is not there stays so: one the caller left out, or an optional one of an object made in C.
        if (v !== undefined || n in o || (!(member ? member.optional.includes(n) : opt) && !held.objects.has(o))) o[n] = v;
    }
    return o;
}

/** The JS object an address is: the caller's own when it was handed in, else one made for it once. */
function __estella_obj_of(at, shape, held) {
    if (at <= 16) return __estella_nil_of(at);
    const known = held.known(at);
    if (known !== undefined) return known;
    const o = shape.tuple ? [] : {};
    held.note(at, o);
    return __estella_obj_read(o, at, shape, held);
}

/** A JS array of numbers into wasm memory, once however often it is held. */
function __estella_nlist_in(a, held) {
    if (a === undefined || a === null) return __estella_nil_at(a);
    const known = held.nlists.get(a);
    if (known !== undefined) return known;
    const at = __estella_list_in(a, new Map()) >>> 0;
    held.nlists.set(a, at);
    held.note(at, a);
    return at;
}

/** The JS array of numbers an address is: the caller's own, else one made for it once. */
function __estella_nlist_of(at, held) {
    if (at <= 16) return __estella_nil_of(at);
    const known = held.known(at);
    if (known !== undefined) return known;
    const a = [];
    held.note(at, a);
    return __estella_list_into(a, at);
}

/** An array of numbers a function returned, its count let go with the rest. */
function __estella_nlist_out(at, held) {
    held.made.push(['n', at >>> 0]);
    return __estella_nlist_of(at >>> 0, held);
}

/** A JS array of objects into wasm memory, once however often it is held. */
function __estella_olist_in(a, shape, held) {
    if (a === undefined || a === null) return __estella_nil_at(a);
    const known = held.olists.get(a);
    if (known !== undefined) return known;
    const at = __estella_wasm.es_olist_alloc(a.length) >>> 0;
    held.olists.set(a, at);
    held.listShapes.set(a, shape);
    held.note(at, a);
    for (let i = 0; i < a.length; i++) if (i in a) __estella_wasm.es_olist_put(at, i, __estella_obj_in(a[i], shape, held));
    return at;
}

/** What an array of objects in wasm memory holds, written into a JS array. */
function __estella_olist_into(a, at, shape, held) {
    const n = __estella_wasm.es_olist_size(at);
    const slots = Array.from(new Uint32Array(__estella_wasm.memory.buffer, __estella_wasm.es_olist_data(at) >>> 0, n));
    a.length = n;
    for (let i = 0; i < n; i++) {
        if (slots[i] === 0) delete a[i];
        else a[i] = __estella_obj_of(slots[i], shape, held);
    }
    const props = __estella_wasm.es_olist_props(at);
    for (let j = 0; j < props; j++) a[__estella_wasm.es_olist_prop_key(at, j)] = __estella_obj_of(__estella_wasm.es_olist_prop_value(at, j) >>> 0, shape, held);
    return a;
}

/** The JS array of objects an address is: the caller's own, else one made for it once. */
function __estella_olist_of(at, shape, held) {
    if (at <= 16) return __estella_nil_of(at);
    const known = held.known(at);
    if (known !== undefined) return known;
    const a = [];
    held.note(at, a);
    return __estella_olist_into(a, at, shape, held);
}

/** An array of objects a function returned, its count let go with the rest. */
function __estella_olist_out(at, shape, held) {
    held.made.push(['o', at >>> 0]);
    return __estella_olist_of(at >>> 0, shape, held);
}

/** Each object and array handed in, back out into the caller's, then every one let go. */
function __estella_objects_back(held) {
    // From the memory the call left: an object or array made in C is read once, where it is first reached.
    const { written, entries } = held;
    const all = written === null;
    for (let i = 0; i < entries.length; i += 3) {
        const bits = all ? -1 : written.shapes[entries[i + 2].name];
        if (bits) __estella_obj_read(entries[i], entries[i + 1], entries[i + 2], held, bits);
    }
    if (held._tables && (all || written.kinds.T)) for (const [o, { at, k }] of held._tables) __estella_table_into(o, at, k, held);
    if (held._alists && (all || written.kinds.A)) for (const [a, { at, k }] of held._alists) __estella_alist_into(a, at, k, held);
    if (held._nlists && (all || written.kinds.l)) for (const [a, at] of held._nlists) __estella_list_into(a, at);
    if (held._bufs && (all || written.kinds.b)) for (const [a, at] of held._bufs) if (!held._read?.has(a)) __estella_buf_into(a, at);
    if (held._olists) for (const [a, at] of held._olists) { const shape = held.listShapes.get(a); if (all || written.kinds[\`L:\${shape.name}\`]) __estella_olist_into(a, at, shape, held); }
    if (held._slists && (all || written.kinds.S)) for (const [a, at] of held._slists) __estella_slist_into(a, at);
    if (held._nlists) for (const at of held._nlists.values()) __estella_wasm.es_list_drop(at);
    if (held._olists) for (const at of held._olists.values()) __estella_wasm.es_olist_drop(at);
    if (held._bufs) for (const at of held._bufs.values()) __estella_wasm.es_buf_drop(at);
    if (held._slists) for (const at of held._slists.values()) __estella_wasm.es_slist_drop(at);
    for (const [k, at] of held.made) (k === 'b' ? __estella_wasm.es_buf_drop : k === 'n' ? __estella_wasm.es_list_drop : k === 's' ? __estella_wasm.es_slist_drop : __estella_wasm.es_olist_drop)(at);
    for (const at of held.texts) __estella_wasm.es_str_drop(at);
    if (held._tables) for (const { at, k } of held._tables.values()) __estella_wasm[\`\${k.T}_drop\`](at);
    for (const { at, k } of held.tablesMade) __estella_wasm[\`\${k.T}_drop\`](at);
    if (held._alists) for (const { at } of held._alists.values()) __estella_wasm.es_alist_drop(at);
    for (const at of held.alistsMade) __estella_wasm.es_alist_drop(at);
    for (let i = 0; i < entries.length; i += 3) __estella_wasm.es_obj_drop(entries[i + 1]);
    for (const at of held.owned) __estella_wasm.es_obj_drop(at);
}

/** JS's TypeError for what the C threw: 1 a field of undefined read, 2 written, 3 and 4 of null; 5 and 6 its RangeErrors of a typed array. */
function __estella_thrown() {
    const kind = __estella_wasm.es_take_thrown();
    return kind === 0 ? null : { value: kind === 7 ? __estella_error_taken() : __estella_type_error(kind) };
}

function __estella_type_error(kind) {
    if (kind > 4) return new RangeError(kind === 5 ? 'Invalid typed array length' : 'offset is out of bounds');
    const at = __estella_wasm.es_thrown_name() >>> 0;
    const bytes = new Uint8Array(__estella_wasm.memory.buffer, at);
    let name = '';
    for (let i = 0; bytes[i] !== 0; i++) name += String.fromCharCode(bytes[i]);
    const of = kind > 2 ? 'null' : 'undefined';
    return new TypeError(kind % 2 === 1 ? \`Cannot read properties of \${of} (reading '\${name}')\` : \`Cannot set properties of \${of} (setting '\${name}')\`);
}
`;

/** A word for a Windows command line: quoted when it holds a space or a quote. */
function quote(word: string): string {
    return /[\s"&|<>^]/.test(word) ? `"${word.replace(/"/g, '\\"')}"` : word;
}

/** Build `options.files` for `options.target` into `options.out`. */
export function build(options: BuildOptions): BuildReport {
    const files = options.files.map((f) => resolve(f));
    const name = options.name ?? basename(files[0]!).replace(/\.[^.]+$/, '');
    const out = resolve(options.out);
    mkdirSync(out, { recursive: true });
    const written: string[] = [];
    const write = (file: string, text: string): void => {
        writeFileSync(join(out, file), text);
        written.push(join(out, file));
    };
    const lowered = lowerModule(files, { besideJs: options.target === 'wasm' });
    const kept = [...lowered.refused];

    if (options.target === 'c') {
        const c = emitModuleC(lowered.fns, lowered.exports, lowered.structs);
        write('estella_lang.h', c.header);
        write(`${name}.h`, c.decls);
        write(`${name}.c`, c.source);
        return { name, target: 'c', compiled: lowered.exports, kept, written };
    }

    const wasmFns = lowered.exports.map((n) => lowered.fns.get(n)!).filter((f) => {
        if (crossable(f, lowered.structs)) return true;
        kept.push({ name: f.name, why: 'it takes or returns an object of a fixed shape no array holds, an instance of a class, a Set or a Map, which the wrapper does not pass to wasm' });
        return false;
    });
    // JS called from inside a call sees the caller's own objects, which a copy here may have moved on from.
    for (const f of [...wasmFns]) {
        if (!lowered.hosted.has(f.name)) continue;
        const copied = f.params.some((p) => ['array', 'buf', 'list', 'map', 'set'].includes(p.type.k) || (p.type.k === 'obj' && !isHostType(withNil(p.type, 0))) || (p.type.k === 'mix' && p.type.of.some((t) => !['f64', 'bool', 'string'].includes(t.k))));
        if (!copied) continue;
        kept.push({ name: f.name, why: 'it asks something of JS while it has copies of what JS handed it' });
        wasmFns.splice(wasmFns.indexOf(f), 1);
    }
    if (!options.all) {
        const better = new Map(wasmFns.map((f) => [f.name, betterInJs(lowered.fns, lowered.hosted, f.name, lowered.structs)] as const));
        // All that may reach a variable that changes is here or none is: one that does little stays with one that does not.
        const bound = (name: string): boolean => lowered.variables.some((v) => v.changes && v.reach.has(name) && wasmFns.some((g) => v.reach.has(g.name) && better.get(g.name) === null));
        for (const f of wasmFns.filter((g) => better.get(g.name) !== null && !bound(g.name))) {
            kept.push({ name: f.name, why: better.get(f.name)! });
            wasmFns.splice(wasmFns.indexOf(f), 1);
        }
    }
    const apart = split(wasmFns, lowered.variables, lowered.hosted);
    for (const [name, v] of apart) {
        kept.push({ name, why: `it may reach the module variable '${v}', which code left to JS may reach too` });
        wasmFns.splice(wasmFns.findIndex((f) => f.name === name), 1);
    }
    const c = emitModuleC(lowered.fns, wasmFns.map((f) => f.name), lowered.structs, { nilInMemory: true });
    write('estella_lang.h', c.header);
    write(`${name}.c`, c.source);
    const emcc = options.emcc ?? findEmcc();
    if (!emcc) throw new Error('build: no emcc (set EMCC, put emcc on PATH, or set EMSDK) to build wasm');
    const wasmFile = join(out, `${name}.wasm`);
    const strings = c.decls.includes('es_str_make');
    const lists = c.decls.includes('es_list_alloc');
    const objects = c.decls.includes('es_obj_new');
    const objectLists = c.decls.includes('es_olist_alloc');
    const stringLists = c.decls.includes('es_slist_alloc');
    const bufs = c.decls.includes('es_buf_make');
    const mixes = c.decls.includes('es_any_drop');
    const tables = [...c.decls.matchAll(/\*(es_(?:map|set)_\w+)_make\(void\)/g)].map((m) => m[1]!);
    const exported = ['_malloc', '_free', ...(strings ? ['_es_str_make', '_es_str_undefined', '_es_str_null', '_es_str_data', '_es_str_widen', '_es_str_length', '_es_str_drop'] : []),
        ...(lists ? ['_es_list_alloc', '_es_list_data', '_es_list_size', '_es_list_props', '_es_list_prop_key', '_es_list_prop_value', '_es_list_drop'] : []),
        ...(objects ? ['_es_obj_new', '_es_obj_put_obj', '_es_undefined', '_es_obj_drop', '_es_take_thrown', '_es_thrown_name'] : []),
        ...(objects && lists ? ['_es_obj_put_list'] : []),
        ...(objects && strings ? ['_es_obj_put_str'] : []),
        ...(objects && stringLists ? ['_es_obj_put_slist'] : []),
        ...(stringLists ? ['_es_slist_alloc', '_es_slist_put', '_es_slist_data', '_es_slist_size', '_es_slist_props', '_es_slist_prop_key',
            '_es_slist_prop_value', '_es_slist_drop', '_es_take_thrown', '_es_thrown_name', '_es_obj_new', '_es_obj_put_obj', '_es_undefined', '_es_obj_drop'] : []),
        ...(objects && objectLists ? ['_es_obj_put_olist'] : []),
        ...tables.flatMap((T) => ['make', 'put', 'read', 'give', 'drop'].map((op) => `_${T}_${op}`)),
        ...(c.decls.includes('es_alist_alloc') ? ['_es_alist_alloc', '_es_alist_data', '_es_alist_size', '_es_alist_props', '_es_alist_prop_key', '_es_alist_prop_at', '_es_alist_drop', '_es_obj_put_alist'] : []),
        ...(c.decls.includes('es_thrown_take') ? ['_es_thrown_take', '_es_any_drop', '_es_take_thrown', '_es_thrown_name'] : []),
        ...(mixes ? ['_es_any_hold', '_es_any_drop', '_es_obj_drop', '_es_str_drop'] : []),
        ...(bufs ? ['_es_buf_make', '_es_buf_data', '_es_buf_length', '_es_buf_owner', '_es_buf_drop', '_es_obj_put_buf', '_es_take_thrown', '_es_thrown_name'] : []),
        ...(objectLists ? ['_es_olist_alloc', '_es_olist_put', '_es_olist_data', '_es_olist_size', '_es_olist_props', '_es_olist_prop_key',
            '_es_olist_prop_value', '_es_olist_drop'] : []),
        ...(c.hosts.length > 0 ? ['_es_host_slots', '_es_host_error', '_es_host_throw', '_es_host_throw_any', '_es_obj_new', '_es_obj_drop'] : []),
        ...wasmFns.map((f) => `_${crossesInMemory(f) ? inMemoryName(f.name) : f.name}`)];
    const args = [
        ...CFLAGS, '-DES_JS_CASE', '--no-entry', '-sSTANDALONE_WASM', '-sALLOW_MEMORY_GROWTH=1',
        `-sEXPORTED_FUNCTIONS=${[...new Set(exported)].join(',')}`, '-o', wasmFile, join(out, `${name}.c`),
    ];
    // emcc is a .bat on Windows, which only a shell runs: one command line, each word quoted.
    const built = process.platform === 'win32'
        ? spawnSync([emcc, ...args].map(quote).join(' '), { encoding: 'utf8', cwd: out, shell: true })
        : spawnSync(emcc, args, { encoding: 'utf8', cwd: out });
    if (built.status !== 0) throw new Error(`build: emcc failed:\n${built.stderr}`);
    written.push(wasmFile);
    const entry = writeJs(files, out, written);
    write(`${name}.js`, wrapper(name, entry, wasmFns, lowered.structs, c.decls.includes('es_take_thrown'), c.decls.includes('es_thrown_take'),
        new Set(wasmFns.filter((f) => lowered.variables.some((v) => v.changes && v.reach.has(f.name))).map((f) => f.name)), c.hosts, readOnlyParams(lowered.fns), writtenKinds(lowered.fns), { cases: c.header.includes('es_js_case'), jsMath: c.source.includes('import_module("math")') }));
    write(`${name}.d.ts`, `// GENERATED by @estella/compiler — do not edit.\nexport * from '${entry}';\n`);
    return { name, target: 'wasm', compiled: wasmFns.map((f) => f.name), kept, written };
}
