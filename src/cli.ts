// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    cli.ts
 * @brief   `estella-compile`: build.ts from the command line.
 */
import { pathToFileURL } from 'node:url';
import { build, type BuildTarget } from './build';

const USAGE = `usage: estella-compile <file.ts>... --out <dir> [--target wasm|c] [--name <name>] [--emcc <path>]

  wasm  <name>.wasm, and <name>.js / <name>.d.ts with the module's own exports
        and types: compiled functions run as wasm, the rest as JS (the default)
  c     <name>.c, <name>.h and estella_lang.h, for a C or C++ build`;

/** Run with `argv` (no node, no script); the exit code. */
export function main(argv: readonly string[], log: (line: string) => void = console.log): number {
    const files: string[] = [];
    let out: string | null = null;
    let target: BuildTarget = 'wasm';
    let name: string | undefined;
    let emcc: string | undefined;
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i]!;
        const value = (): string => {
            const v = argv[++i];
            if (v === undefined) throw new Error(`${a} needs a value`);
            return v;
        };
        if (a === '--out' || a === '-o') out = value();
        else if (a === '--target') {
            const t = value();
            if (t !== 'wasm' && t !== 'c') { log(`unknown target '${t}'\n${USAGE}`); return 2; }
            target = t;
        } else if (a === '--name') name = value();
        else if (a === '--emcc') emcc = value();
        else if (a === '--help' || a === '-h') { log(USAGE); return 0; }
        else if (a.startsWith('-')) { log(`unknown option '${a}'\n${USAGE}`); return 2; }
        else files.push(a);
    }
    if (files.length === 0 || !out) { log(USAGE); return 2; }
    try {
        const report = build({ files, out, target, ...(name ? { name } : {}), ...(emcc ? { emcc } : {}) });
        log(`${report.name} (${report.target}): ${report.compiled.length} compiled, ${report.kept.length} left to JS`);
        for (const n of report.compiled) log(`  compiled  ${n}`);
        for (const k of report.kept) log(`  JS        ${k.name}: ${k.why}`);
        return 0;
    } catch (e) {
        log(e instanceof Error ? e.message : String(e));
        return 1;
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    process.exitCode = main(process.argv.slice(2));
}
