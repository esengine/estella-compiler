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
import type { EirFn, EirType } from './eir';
import { lowerModule } from './frontend';
import { HOLE_HI, HOLE_LO } from './lists';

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

/** Whether the wrapper can pass a function's values across: numbers, booleans, typed arrays. */
function crossable(f: EirFn): boolean {
    const value = (t: EirType): boolean => t.k === 'f64' || t.k === 'bool' || t.k === 'array' || t.k === 'string' || t.k === 'list';
    return f.params.every((p) => value(p.type)) && (f.ret.k === 'f64' || f.ret.k === 'bool' || f.ret.k === 'void' || f.ret.k === 'string' || f.ret.k === 'list');
}

const CTOR: Record<string, string> = {
    f64: 'Float64Array', f32: 'Float32Array', i32: 'Int32Array', u32: 'Uint32Array', i16: 'Int16Array',
    u16: 'Uint16Array', i8: 'Int8Array', u8: 'Uint8Array', u8c: 'Uint8ClampedArray',
};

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
function wrapper(name: string, entry: string, fns: readonly EirFn[]): string {
    const functions = fns.map((f) => {
        const params = f.params.map((_, i) => `p${i}`);
        const arrays = f.params.flatMap((p, i) => (p.type.k === 'array' ? [{ i, ctor: CTOR[p.type.elem]! }] : []));
        const lines = [`export function ${f.name}(${params.join(', ')}) {`];
        for (const a of arrays) lines.push(`    if (!(p${a.i} instanceof ${a.ctor})) return __estella_js.${f.name}(${params.join(', ')});`);
        const texts = f.params.flatMap((p, i) => (p.type.k === 'string' ? [i] : []));
        for (const i of texts) lines.push(`    if (typeof p${i} !== 'string') return __estella_js.${f.name}(${params.join(', ')});`);
        if (arrays.length > 1) lines.push(`    if (__estella_shared(${arrays.map((a) => `p${a.i}`).join(', ')})) return __estella_js.${f.name}(${params.join(', ')});`);
        // An array of numbers and nothing else: holes are fine, an element that is no number or a key that is no index is not.
        const lists = f.params.flatMap((p, i) => (p.type.k === 'list' ? [i] : []));
        for (const i of lists) lines.push(`    if (!__estella_plain(p${i})) return __estella_js.${f.name}(${params.join(', ')});`);
        if (lists.length > 0 || f.ret.k === 'list') lines.push('    const held = new Map();');
        for (const a of arrays) lines.push(`    const m${a.i} = __estella_enter(p${a.i});`);
        for (const i of texts) lines.push(`    const m${i} = __estella_text_in(p${i});`);
        for (const i of lists) lines.push(`    const m${i} = __estella_list_in(p${i}, held);`);
        const args = f.params.map((p, i) => (p.type.k === 'array' ? `m${i}, p${i}.length` : p.type.k === 'bool' ? `p${i} ? 1 : 0` : p.type.k === 'string' || p.type.k === 'list' ? `m${i}` : `p${i}`));
        const call = `__estella_wasm.${f.name}(${args.join(', ')})`;
        const ret = f.ret.k === 'bool' ? `return ${call} !== 0;` : f.ret.k === 'void' ? `${call};`
            : f.ret.k === 'string' ? `return __estella_text_out(${call});`
                : f.ret.k === 'list' ? `return __estella_list_out(${call}, held);` : `return ${call};`;
        if (arrays.length === 0 && texts.length === 0 && lists.length === 0) {
            lines.push(`    ${ret}`);
        } else {
            lines.push('    try {', `        ${ret}`, '    } finally {');
            for (const a of arrays) lines.push(`        __estella_leave(p${a.i}, m${a.i});`);
            for (const i of texts) lines.push(`        __estella_wasm.es_str_drop(m${i});`);
            if (lists.length > 0) lines.push('        __estella_lists_back(held);');
            lines.push('    }');
        }
        lines.push('}');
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
const __estella_wasm = (await WebAssembly.instantiate(__estella_module, __estella_imports)).exports;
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

/** A JS string into wasm memory, by code unit: a lone surrogate stays one. */
function __estella_text_in(s) {
    const at = __estella_wasm.es_str_make(s.length);
    const units = new Uint16Array(__estella_wasm.memory.buffer, __estella_wasm.es_str_data(at), s.length);
    for (let i = 0; i < s.length; i++) units[i] = s.charCodeAt(i);
    return at;
}

/** A string a function returned, read back by code unit and let go. */
function __estella_text_out(at) {
    const n = __estella_wasm.es_str_length(at);
    const units = new Uint16Array(__estella_wasm.memory.buffer, __estella_wasm.es_str_data(at), n);
    let out = '';
    for (let i = 0; i < n; i += 4096) out += String.fromCharCode.apply(null, units.subarray(i, Math.min(n, i + 4096)));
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

${functions.join('\n\n')}
`;
}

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
    const lowered = lowerModule(files);
    const kept = [...lowered.refused];

    if (options.target === 'c') {
        const c = emitModuleC(lowered.fns, lowered.exports, lowered.structs);
        write('estella_lang.h', c.header);
        write(`${name}.h`, c.decls);
        write(`${name}.c`, c.source);
        return { name, target: 'c', compiled: lowered.exports, kept, written };
    }

    const wasmFns = lowered.exports.map((n) => lowered.fns.get(n)!).filter((f) => {
        if (crossable(f)) return true;
        kept.push({ name: f.name, why: 'it takes or returns an object, which the wrapper does not pass to wasm' });
        return false;
    });
    const c = emitModuleC(lowered.fns, wasmFns.map((f) => f.name), lowered.structs);
    write('estella_lang.h', c.header);
    write(`${name}.c`, c.source);
    const emcc = options.emcc ?? findEmcc();
    if (!emcc) throw new Error('build: no emcc (set EMCC, put emcc on PATH, or set EMSDK) to build wasm');
    const wasmFile = join(out, `${name}.wasm`);
    const strings = c.decls.includes('es_str_make');
    const lists = c.decls.includes('es_list_alloc');
    const exported = ['_malloc', '_free', ...(strings ? ['_es_str_make', '_es_str_data', '_es_str_length', '_es_str_drop'] : []),
        ...(lists ? ['_es_list_alloc', '_es_list_data', '_es_list_size', '_es_list_props', '_es_list_prop_key', '_es_list_prop_value', '_es_list_drop'] : []),
        ...wasmFns.map((f) => `_${f.name}`)];
    const args = [
        ...CFLAGS, '--no-entry', '-sSTANDALONE_WASM', '-sALLOW_MEMORY_GROWTH=1',
        `-sEXPORTED_FUNCTIONS=${exported.join(',')}`, '-o', wasmFile, join(out, `${name}.c`),
    ];
    // emcc is a .bat on Windows, which only a shell runs: one command line, each word quoted.
    const built = process.platform === 'win32'
        ? spawnSync([emcc, ...args].map(quote).join(' '), { encoding: 'utf8', cwd: out, shell: true })
        : spawnSync(emcc, args, { encoding: 'utf8', cwd: out });
    if (built.status !== 0) throw new Error(`build: emcc failed:\n${built.stderr}`);
    written.push(wasmFile);
    const entry = writeJs(files, out, written);
    write(`${name}.js`, wrapper(name, entry, wasmFns));
    write(`${name}.d.ts`, `// GENERATED by @estella/compiler — do not edit.\nexport * from '${entry}';\n`);
    return { name, target: 'wasm', compiled: wasmFns.map((f) => f.name), kept, written };
}
