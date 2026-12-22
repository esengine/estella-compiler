// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    codegen/systems.ts
 * @brief   A module of systems as C, against the SysCtx contract: the source, its offsets and its manifest.
 */
import { moduleEffects } from '../effects';
import { moduleFacts, type FnFacts } from '../facts';
import { allocRuntime, recordsRuntime, THROWN_EXPORTS } from '../runtime';
import { abiHandshake, planFor, type AbiHandshake, type AbiLayout, type SysPlan } from '../abi';
import { VOID, type CallSite, type CompShape, type EirFn, type EirModule, type EirSystem } from '../eir';
import { ADDR_MIX, runtimeHeader } from './abiHeader';
import { cSymbol, fnSignature, structTypedefs } from './ctypes';
import { calledFns, hasEmit, stringsOf, writesCommands } from './walk';
import { moduleState } from './literals';
import { counted as holdsCounted, refPartsOf, refRuntimeOf } from './refParts';
import type { Unit } from './emitState';
import { FnEmitter } from './emitFn';
import { SystemEmitter } from './emitSystem';

export interface CModule {
    /** `estella_abi.h` — the contract's C side, and the only thing the code calls. */
    readonly header: string;
    /**
     * `estella_offsets.h` — where each field this program touches lives, from
     * EHT. Its own header rather than part of the source, because the engine
     * side has to assert against the SAME numbers: an `offsetof` that disagrees
     * with one of these is a read of a different field.
     */
    readonly offsets: string;
    /**
     * The translation unit: module functions and systems, and NOTHING else. A
     * module that shares the engine's memory must have no data section — a
     * static of its own is written at a link-time address the engine already
     * owns, which silently overwrites whatever is there.
     */
    readonly source: string;
    /**
     * The handshake constant and the declaration table, as a second translation
     * unit. A host that links against the engine reads them out of the artifact;
     * a host that loads the wasm reads the manifest instead, and must not
     * compile this.
     */
    readonly decls: string;

    /**
     * For a host that links the module into the app (iOS): a third unit that
     * hands the declaration table and handshake to `es_aot_register_linked`
     * from a load-time constructor, or when `es_link_systems` is called.
     */
    readonly link: string;
    /** All symbols the runtime calls to identify the artifact and dispatch its systems. */
    readonly symbols: readonly string[];
    /**
     * Every string literal the code compares or stores, sorted. It holds each
     * as the engine's id, a constant; the engine has to know the text behind
     * that id before the module runs, and to refuse the module if another
     * string already has it. The manifest carries this list for that.
     */
    readonly strings: readonly string[];
    /**
     * The deferred calls the emitted systems make, for the manifest: the host
     * reads each record off its channel and makes the call this template says.
     */
    readonly calls: readonly CallSite[];
    /**
     * The names a throw names (es_thrown_field_id's numbers index it), for the manifest: the module shares the
     * engine's memory and may hold no string of its own. Empty where no system can throw.
     */
    readonly throwNames: readonly string[];
    /**
     * The handshake: what this module baked in about the ENGINE and about the
     * PROJECT, each so a loader can say which one moved.
     */
    readonly handshake: AbiHandshake;
}

// =============================================================================
// the module
// =============================================================================

/**
 * Emit C for the given systems. The caller decides which — `verifySystem` has to
 * have passed first, because this lowering is total over VALID EIR and its
 * reaction to invalid EIR is to throw, which is the right reaction to a compiler
 * bug and the wrong one to a source file outside the subset.
 */
/**
 * The helpers the systems call, what they hold, and what each may write or throw (effects.ts), as a module of
 * functions reads them: one answer for the C (the order of operands, the tests after calls, threads; a system that
 * calls one that throws stops there and says so) and for the declaration a host reads (`throws`).
 */
function helpersOf(module: EirModule, systems: readonly EirSystem[]) {
    const called = calledFns(module, systems);
    const helperFns = called.map((name) => module.fns.get(name)!);
    // A system body holds what a helper holds, so the runtime parts and the effects are asked of both.
    const bodies = systems.map(asFn);
    const shown = JSON.stringify([helperFns, bodies]);
    const boxed = [...(module.structs?.values() ?? [])].filter((d) => d.boxed && shown.includes(`"name":"${d.name}"`));
    const parts = refPartsOf([...helperFns, ...bodies], boxed);
    const effects = moduleEffects(new Map([...helperFns, ...bodies].map((f) => [f.name, f])), parts.nilStrings);
    /** Whether a call of `sys` may end in a TypeError: its own body's, or a helper's it calls. */
    const throws = (sys: EirSystem): boolean => effects.throws.has(asFn(sys).name);
    return { called, helperFns, parts, effects, throws, shown };
}

/** A system body as the function it is to the analyses that walk functions, under a name no function has. */
function asFn(sys: EirSystem): EirFn {
    return { name: `%system:${sys.name}`, params: sys.params, locals: sys.locals, body: sys.body, ret: VOID };
}

export function emitC(
    module: EirModule,
    layout: AbiLayout,
    systems: readonly EirSystem[],
    /** `sizeof(es_addr_t)` where this artifact will run: 4 for a host owning one
     *  block it addresses by offset, 8 where an address is a pointer. The machine
     *  and not the contract, so it is mixed into the handshake and not into the
     *  offsets — the digest is what refuses a 32-bit module to a 64-bit host. */
    addressBytes: 4 | 8 = 4,
): CModule {
    const offsets = new Map<string, number>();
    const plans = systems.map((s) => planFor(s));
    const bodies: string[] = [];

    // Module functions first: a system may call one, and C wants it declared
    // before the call. Only the ones still reachable after the inliner ran are
    // emitted, because an unreferenced static would warn.
    const { called, parts, effects, throws: throwsOf, shown } = helpersOf(module, systems);
    const allShapes = [...(module.structs?.values() ?? [])];
    // The object shapes they hold, then each helper declared: one compiled whole may call another, or itself.
    // All of them when any is used: one may hold another, and a typedef nothing names costs nothing.
    const shapes = /"k":"(struct|obj)"/.test(shown) ? allShapes.filter((d) => !d.boxed || parts.objects) : [];
    if (shapes.length > 0) bodies.push(...structTypedefs(shapes, parts));
    if (called.length > 0) bodies.push(...called.map((name) => `${fnSignature(module.fns.get(name)!)};`), '');
    // What the range analysis proves of them: int64 locals and untested accesses, as in a module of functions.
    // A helper holding an engine's string (which the SSA does not take) is emitted without them.
    let facts: ReadonlyMap<string, FnFacts> = new Map();
    try {
        facts = moduleFacts(new Map(called.map((name) => [name, module.fns.get(name)!])));
    } catch (e) {
        if (!(e instanceof Error) || !e.message.startsWith('ssa: ')) throw e;
    }
    // Strings, arrays and objects a helper holds run on the language runtime, written into this unit with the literals.
    const counted = holdsCounted(parts);
    const literals = new Map<string, string>();
    const unit: Unit = {
        layout, offsets, literals, structDefs: module.structs ?? new Map(), pure: effects.pure, throwers: effects.throws, writers: effects.writes, raisers: effects.raises,
        undefStrings: parts.nilStrings, throwNames: new Map(), catches: false,
    };
    const helpers: string[] = [];
    for (const name of called) {
        const e = new FnEmitter(unit);
        e.fn(module.fns.get(name)!, facts.get(name) ?? null);
        helpers.push(e.text);
    }
    // The systems before the module state, which holds every literal a helper or a system body names.
    const systemTexts = systems.map((sys, i) => {
        const e = new SystemEmitter(unit, plans[i]!);
        e.system(sys);
        return e.text;
    });
    // A system that appends records (commands, events) grows them in memory of the module's own (records.h).
    const appends = systems.some((sys) => hasEmit(sys.body));
    if (appends) bodies.unshift(...(counted ? [] : [allocRuntime()]), recordsRuntime(), '');
    if (counted) {
        bodies.unshift(refRuntimeOf(parts), '#ifdef ES_REF_COUNT', 'long es_ref_live = 0;', '#endif', ...moduleState(literals), '');
    }
    bodies.push(...helpers, ...systemTexts);
    // A system that may throw leaves it for its host to take after the call, with what it wrote before.
    const throws = systems.some(throwsOf);
    if (throws) bodies.push(THROWN_EXPORTS);
    // The state's size and its writer, and where the loader sets the stack's limits, whose base the state is.
    const moduleExports = [
        ...(counted ? ['es_state_bytes', 'es_state_init', 'emscripten_stack_set_limits'] : []),
        ...(throws ? ['es_take_thrown', 'es_thrown_field_id'] : []),
        // What lets a record buffer the module grew go, after its host has read it.
        ...(appends ? ['es_records_free'] : []),
    ];

    const manifest = emitManifest(systems, plans);
    const strings = stringsOf(module, systems);
    const calls = plans.flatMap((p) => p.writers)
        .map((w) => module.calls?.get(w.event))
        .filter((c): c is CallSite => c !== undefined);
    const throwNames = throws ? [...unit.throwNames.keys()] : [];
    const handshake = abiHandshake(module.comps, plans, addressBytes, strings, calls, throwNames);
    const contractWords = [
        ['es_module_contract_lo', handshake.moduleContract.slice(8)],
        ['es_module_contract_hi', handshake.moduleContract.slice(0, 8)],
    ] as const;
    const macros = [...offsets].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `#define ${k} ${v}u`);
    const offsetsHeader = [
        '/* GENERATED by @estella/compiler — do not edit. */',
        '/* Field offsets from EHT, for the systems this program compiled. The',
        '   engine side asserts its own offsetof against these: a disagreement is',
        '   a read of a DIFFERENT FIELD, not an error. */',
        '#ifndef ESTELLA_OFFSETS_H',
        '#define ESTELLA_OFFSETS_H',
        '',
        ...macros,
        '',
        '#endif /* ESTELLA_OFFSETS_H */',
        '',
    ].join('\n');
    const source = [
        '/* GENERATED by @estella/compiler — do not edit. */',
        '/* This file calls the engine zero times, and holds no data of its own. */',
        '#include "estella_abi.h"',
        '#include "estella_offsets.h"',
        '',
        // Functions rather than a constant: a module sharing the engine's
        // memory may carry no data section, and both roads compile this file.
        '/* Which BUILD this is, for a loader holding the sidecar written beside',
        '   it. The two digests above answer "is this engine right" and "are the',
        '   project shapes right"; neither answers "are these two the same pair". */',
        ...contractWords.map(([name, hex]) => `ES_EXPORT uint32_t ${name}(void) { return 0x${hex}u; }`),
        '',
        ...bodies,
    ].join('\n');
    const decls = [
        '/* GENERATED by @estella/compiler — do not edit. */',
        '/* The static half: what this module is, for a host that reads it out of',
        '   the artifact rather than out of a manifest beside it. Separate because',
        '   a wasm module sharing the ENGINE\'s memory must carry no data section —',
        '   its bytes would land at a link-time address the engine already owns. */',
        '#include "estella_abi.h"',
        '',
        '/* What this module baked in about the engine it was built for. A',
        '   host compares before it maps anything — a mismatch is not a wrong',
        '   answer, it is a read of a different field. The address width belongs',
        '   to the MACHINE, so it mixes in here rather than in the compiler and a',
        '   32-bit artifact cannot load into a 64-bit host. */',
        `#define ES_ABI_ENGINE_DIGEST 0x${handshake.engineAbi}ULL`,
        'ES_EXPORT const uint64_t es_abi_hash =',
        `    ES_ABI_ENGINE_DIGEST ^ (${ADDR_MIX}ULL * (uint64_t)sizeof(es_addr_t));`,
        '',
        ...systems.map((s) => `ES_EXPORT void ${cSymbol(s.name)}(es_addr_t es_ctx);`),
        '',
        ...manifest,
    ].join('\n');

    return {
        header: runtimeHeader(),
        offsets: offsetsHeader,
        source,
        decls,
        link: linkUnit(throws, appends),
        // With the state's two functions where a helper holds strings or arrays (see moduleState), and what takes a throw.
        symbols: [...systems.map((s) => cSymbol(s.name)), ...contractWords.map(([name]) => name), ...moduleExports],
        strings,
        calls,
        throwNames,
        handshake,
    };
}

/**
 * The link unit, for a host that links the module into the app: it hands over at load time what a loader would read
 * out of a library. Its ABI is the same for every module, but for what some carry: what takes a system's throw
 * (es_aot_register_thrown) and what lets a record buffer a system grew go (es_aot_register_records), each handed
 * over after es_aot_register_linked.
 */
function linkUnit(throws: boolean, appends: boolean): string {
    const externs = [
        ...(throws ? ['int es_take_thrown(void);', 'uint32_t es_thrown_field_id(void);'] : []),
        ...(appends ? ['void es_records_free(es_addr_t buf);'] : []),
    ];
    const hosts = [
        ...(throws ? ['void es_aot_register_thrown(int (*take_thrown)(void), uint32_t (*thrown_field)(void));'] : []),
        ...(appends ? ['void es_aot_register_records(void (*records_free)(es_addr_t));'] : []),
    ];
    const registers = [
        ...(throws ? ['    es_aot_register_thrown(es_take_thrown, es_thrown_field_id);'] : []),
        ...(appends ? ['    es_aot_register_records(es_records_free);'] : []),
    ];
    return `/* GENERATED by @estella/compiler — do not edit. */
/* For a host that links this module into the app rather than loading it: the
   symbols a loader would have read out of a library, handed over at load time. */
#include "estella_abi.h"

extern const uint64_t es_abi_hash;
extern const EsSystemDecl es_systems[];
extern const uint32_t es_system_count;
uint32_t es_module_contract_lo(void);
uint32_t es_module_contract_hi(void);
${externs.map((l) => `${l}\n`).join('')}
/* Defined by the host. */
void es_aot_register_linked(const uint64_t *hash, const EsSystemDecl *systems, const uint32_t *count,
                            uint32_t (*contract_lo)(void), uint32_t (*contract_hi)(void));
${hosts.map((l) => `${l}\n`).join('')}
void es_link_systems(void);
void es_link_systems(void) {
    es_aot_register_linked(&es_abi_hash, es_systems, &es_system_count,
                           es_module_contract_lo, es_module_contract_hi);
${registers.map((l) => `${l}\n`).join('')}}

#if defined(__GNUC__) || defined(__clang__)
/* Before main, so before any script asks to install the module. */
__attribute__((constructor)) static void es_link_systems_at_load(void) { es_link_systems(); }
#endif
`;
}

/**
 * The table a host walks to call these systems: each one's symbol, and the
 * component and resource NAMES its ctx tables have to be filled from. Without it
 * every host writes the same list a second time, and the second list is the one
 * that goes stale.
 */
function emitManifest(systems: readonly EirSystem[], plans: readonly SysPlan[]): string[] {
    const out: string[] = ['/* The systems in this file, and what each one needs filled in. */'];
    const rows: string[] = [];
    systems.forEach((sys, i) => {
        const plan = plans[i]!;
        const tag = cSymbol(sys.name);
        plan.queries.forEach((args, k) => {
            out.push(`static const char *const ${tag}_q${k}_comps[] = { `
                + `${args.map((a) => JSON.stringify(a.comp)).join(', ')} };`);
            out.push(`static const unsigned char ${tag}_q${k}_mut[] = { `
                + `${args.map((a) => (a.mut ? '1u' : '0u')).join(', ')} };`);
        });
        if (plan.queries.length > 0) {
            const entries = plan.queries.map((args, k) =>
                `{ ${tag}_q${k}_comps, ${tag}_q${k}_mut, ${args.length}u }`);
            out.push(`static const EsQueryDecl ${tag}_queries[] = { ${entries.join(', ')} };`);
        }
        if (plan.resources.length > 0) {
            out.push(`static const char *const ${tag}_resources[] = { `
                + `${plan.resources.map((r) => JSON.stringify(r.name)).join(', ')} };`);
            out.push(`static const unsigned char ${tag}_resources_mut[] = { `
                + `${plan.resources.map((r) => (r.mut ? '1u' : '0u')).join(', ')} };`);
        }
        // C has no zero-length array, so an empty table is a null pointer and a
        // count of zero — which is also what a host would check anyway.
        rows.push(`    { ${JSON.stringify(sys.name)}, ${tag}, `
            + `${plan.queries.length > 0 ? `${tag}_queries` : 'NULL'}, `
            + `${plan.resources.length > 0 ? `${tag}_resources` : 'NULL'}, `
            + `${plan.resources.length > 0 ? `${tag}_resources_mut` : 'NULL'}, `
            + `${plan.queries.length}u, ${plan.resources.length}u },`);
    });
    out.push('');
    out.push('ES_EXPORT const EsSystemDecl es_systems[] = {');
    out.push(...rows);
    out.push('};');
    out.push(`ES_EXPORT const uint32_t es_system_count = ${systems.length}u;`);
    out.push('');
    return out;
}


/**
 * What a module DECLARES, as a host or a runtime reads it — one mapping, where
 * there were two. Structurally typed rather than against the SDK's
 * `AotSystemDecl`: naming that type would pull the whole runtime in here.
 */
export interface ModuleDeclaration {
    readonly name: string;
    readonly symbol: string;
    readonly queries: { comp: string; mut: boolean }[][];
    /** Per query, the components its rows must lack. Absent where no query has a filter. */
    readonly queryWithout?: string[][];
    readonly resources: { name: string; mut: boolean; fields?: string[]; strings?: string[] }[];
    readonly readers: { slot: number; event: string; fields: string[] }[];
    readonly writers: { slot: number; event: string; fields: string[] }[];
    /** Whether the body appends a command record, which a host has to flush. */
    readonly commands: boolean;
    /** Whether a call may end in a TypeError (a helper reading a field of undefined), which a host has to take
     *  with es_take_thrown after applying what the call wrote, and throw. */
    readonly throws: boolean;
}

export function moduleDeclarations(
    module: EirModule,
    systems: readonly EirSystem[],
): ModuleDeclaration[] {
    const fieldsOf = (table: ReadonlyMap<string, CompShape>, name: string): string[] =>
        [...(table.get(name)?.fields.keys() ?? [])];
    const throwsOf = helpersOf(module, systems).throws;
    return systems.map((sys) => {
        const plan = planFor(sys);
        return {
            name: sys.name,
            symbol: cSymbol(sys.name),
            queries: plan.queries.map((q) => q.map((a) => ({ comp: a.comp, mut: a.mut }))),
            // Only where some query has one: a manifest without them reads as it did before filters.
            ...(plan.without.some((w) => w.length > 0) ? { queryWithout: plan.without.map((w) => [...w]) } : {}),
            // An ENGINE resource's shape is `engineAbi`'s; only a project's own
            // travels here, because only the build knows its field order.
            resources: plan.resources.map((r) => {
                if (!module.userResources.has(r.name)) return { name: r.name, mut: r.mut };
                const shape = module.comps.get(r.name);
                const strings = [...(shape?.fields ?? [])].filter(([, f]) => f.type.k === 'str').map(([n]) => n);
                return strings.length === 0 ? { name: r.name, mut: r.mut, fields: fieldsOf(module.comps, r.name) }
                    : { name: r.name, mut: r.mut, fields: fieldsOf(module.comps, r.name), strings };
            }),
            readers: plan.readers.map((r) => ({
                slot: r.slot, event: r.event, fields: fieldsOf(module.events, r.event),
            })),
            writers: plan.writers.map((w) => ({
                slot: w.slot, event: w.event, fields: fieldsOf(module.events, w.event),
            })),
            commands: writesCommands(sys, plan),
            throws: throwsOf(sys),
        };
    });
}
