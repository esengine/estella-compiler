// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * @file    ssaInterp.ts — runs a module's SSA, block by block: test scaffolding
 *          that checks buildSsa against the EIR interpreter, and the range
 *          analysis against every value a run makes.
 *
 * @details Its answers are the compiled code's: a read from outside an array
 *          is NaN. Beside each value it keeps whether that NaN came from such a
 *          read (JS's undefined), which only an observer looks at.
 */
import { listOpRaw, START, textOp, type FnArg, type FnObject, type SsaFn, type SsaInst } from '../src/index';
import { hostDone, hostThrown } from '../src/host';
import { bufOp, caughtOf, errorOf, isKind, mixOp, pickOf, shapedAs, collOp, Thrown } from '../src/interp';

type Value = number | boolean | FnObject | ArrayLike<number> | undefined;

/** Sees each value an instruction makes, and whether it is a read from outside an array. */
export type Observer = (fn: SsaFn, inst: SsaInst, value: Value, undef: boolean) => void;

interface Out { value: Value; undef: boolean }

/** Which fields of an object hold a read from outside an array. */
const UNDEF_FIELDS = new WeakMap<object, Set<string>>();

function walk(o: FnObject, path: readonly string[]): { owner: FnObject; key: string } {
    let cur = o;
    for (const k of path.slice(0, -1)) cur = cur[k] as FnObject;
    return { owner: cur, key: path[path.length - 1]! };
}

export function runSsa(fns: ReadonlyMap<string, SsaFn>, name: string, args: readonly FnArg[], observe?: Observer): Value {
    try {
        return run(fns, fns.get(name)!, args.map((a) => ({ value: a as Value, undef: false })), observe).value;
    } catch (e) {
        throw e instanceof Thrown ? errorOf(e.value) : e;
    }
}

/** Each module's variables, given their first values the first time one is asked for. */
const STATES = new WeakMap<ReadonlyMap<string, SsaFn>, object>();

function stateOf(fns: ReadonlyMap<string, SsaFn>): object {
    let state = STATES.get(fns);
    if (!state) {
        state = {};
        STATES.set(fns, state);
        for (const [name, f] of fns) if (name.startsWith(START)) run(fns, f, []);
    }
    return state;
}

function run(fns: ReadonlyMap<string, SsaFn>, f: SsaFn, args: readonly Out[], observe?: Observer): Out {
    const env = new Map<number, Out>();
    const set = (inst: SsaInst, out: Out): void => {
        env.set(inst.id, out);
        observe?.(f, inst, out.value, out.undef);
    };
    const get = (id: number): Out => {
        const v = env.get(id);
        if (!v) throw new Error(`ssa interp: %${id} read before it is defined in ${f.name}`);
        return v;
    };
    const num = (id: number): number => get(id).value as number;
    let prev = -1;
    let scope: { from: number; to: number } | null = null;
    let taken: unknown;
    let at = 0;
    for (let steps = 0; ; steps++) {
        if (steps > 50_000_000) throw new Error(`ssa interp: ${f.name} does not end`);
        const block = f.blocks[at]!;
        // Phis read their arguments as the block is entered, all at once.
        const k = block.preds.indexOf(prev);
        const incoming = block.phis.map((p) => get(p.args[k]!));
        block.phis.forEach((p, i) => set(p, incoming[i]!));
        try {
        for (const inst of block.insts) {
            const a = inst.args;
            switch (inst.op) {
                case 'raised': scope = inst.scope > 0 ? { from: at, to: (block.term as { then: number }).then } : null; set(inst, { value: false, undef: false }); break;
                case 'caught': set(inst, { value: taken as Value, undef: taken === undefined }); break;
                case 'raise': throw new Thrown(get(a[0]!).value);
                case 'param': set(inst, args[inst.index]!); break;
                case 'const': set(inst, { value: inst.value, undef: false }); break;
                case 'dead': throw new Error(`ssa interp: a dead value ran in ${f.name}`);
                case 'pi': set(inst, get(a[0]!)); break;
                case 'neg': set(inst, { value: -num(a[0]!), undef: false }); break;
                case 'not': set(inst, { value: !get(a[0]!).value, undef: false }); break;
                case 'len': set(inst, { value: (get(a[0]!).value as ArrayLike<number>).length, undef: false }); break;
                case 'bin': {
                    const l = num(a[0]!);
                    const r = num(a[1]!);
                    const v = ((): number | boolean => {
                        switch (inst.bin) {
                            case '+': return l + r;
                            case '-': return l - r;
                            case '*': return l * r;
                            case '/': return l / r;
                            case '%': return l % r;
                            case '<': return l < r;
                            case '<=': return l <= r;
                            case '>': return l > r;
                            case '>=': return l >= r;
                            case '==': return l === r;
                            case '!=': return l !== r;
                            case '|': return l | r;
                            case '&': return l & r;
                            case '^': return l ^ r;
                            case '<<': return l << r;
                            case '>>': return l >> r;
                            case '>>>': return l >>> r;
                        }
                    })();
                    set(inst, { value: v, undef: false });
                    break;
                }
                case 'math': {
                    const m = (Math as unknown as Record<string, (...xs: number[]) => number>)[inst.fn]!;
                    set(inst, { value: m(...a.map(num)), undef: false });
                    break;
                }
                case 'call': set(inst, run(fns, fns.get(inst.fn)!, a.map(get), observe)); break;
                case 'load': {
                    const arr = get(a[0]!).value as ArrayLike<number>;
                    const v = arr[num(a[1]!)];
                    set(inst, v === undefined ? { value: inst.type.nil ? undefined : NaN, undef: true } : { value: v, undef: false });
                    break;
                }
                case 'store': {
                    (get(a[0]!).value as Record<number, number>)[num(a[1]!)] = num(a[2]!);
                    break;
                }
                case 'text': set(inst, { value: inst.value as unknown as number, undef: false }); break;
                case 'strop': set(inst, { value: textOp(inst.fn, a.map((x) => get(x).value)) as number, undef: false }); break;
                case 'bop': {
                    const args = a.map((x) => get(x).value as unknown);
                    const miss = inst.fn === 'get' && (args[0] as Float64Array)[args[1] as number] === undefined;
                    set(inst, { value: bufOp(inst.fn, args, inst.type) as Value, undef: miss });
                    break;
                }
                case 'mix': set(inst, get(a[0]!)); break;
                case 'pick': {
                    const from = get(a[0]!);
                    const v = pickOf(from.value, f.values[a[0]!]!.type, inst.type);
                    set(inst, v === from.value ? from : { value: v as Value, undef: v === undefined });
                    break;
                }
                case 'is': set(inst, { value: isKind(get(a[0]!).value, inst.kinds, inst.shape), undef: false }); break;
                case 'mop': set(inst, { value: mixOp(inst.fn, a.map((x) => get(x).value)) as Value, undef: false }); break;
                case 'absent': set(inst, { value: undefined, undef: true }); break;
                case 'cast': case 'view': set(inst, get(a[0]!)); break;
                case 'host': {
                    let v: unknown;
                    try { v = hostDone(inst.of, a.map((x) => get(x).value), inst.type); } catch (x) { throw new Thrown(hostThrown(x)); }
                    set(inst, { value: v as Value, undef: v === undefined });
                    break;
                }
                case 'cop': {
                    const args = a.map((x) => get(x).value as unknown);
                    // A key it lacks answers undefined: NaN for a number, as the layer reads it.
                    const miss = inst.fn === 'get' && collOp('has', args, false) === false;
                    set(inst, { value: collOp(inst.fn, args, inst.type.k === 'f64' && !inst.type.nil, inst.type) as number, undef: miss });
                    break;
                }
                case 'lop': {
                    const v = listOpRaw(inst.fn, a.map((x) => get(x).value));
                    // An array of objects answers undefined as itself.
                    set(inst, v === undefined && (inst.fn === 'get' || inst.fn === 'pop') && inst.type.k === 'f64'
                        ? { value: inst.type.nil ? undefined : NaN, undef: true } : { value: v as number, undef: false });
                    break;
                }
                case 'hold': set(inst, get(a[0]!)); break;
                case 'nil': set(inst, { value: (inst.which === 1 ? undefined : null) as Value, undef: inst.which === 1 }); break;
                case 'state': set(inst, { value: stateOf(fns) as unknown as Value, undef: false }); break;
                case 'as': {
                    const v = get(a[0]!);
                    const nothing = (v.value as unknown) === undefined || (v.value as unknown) === null;
                    const plain = inst.type.k === 'f64' ? ((v.value as unknown) === undefined ? NaN : 0) : false;
                    set(inst, nothing && !inst.type.nil && (inst.type.k === 'f64' || inst.type.k === 'bool') ? { value: plain, undef: v.undef } : v);
                    break;
                }
                case 'isnil': {
                    const v = get(a[0]!).value as unknown;
                    set(inst, { value: (v === undefined && (inst.which & 1) !== 0) || (v === null && (inst.which & 2) !== 0), undef: false });
                    break;
                }
                case 'nileq': set(inst, { value: get(a[0]!).value === get(a[1]!).value, undef: false }); break;
                case 'defined':
                    // A method or a field of undefined throws when it is read (a field written, once its value is taken).
                    if (get(a[0]!).value === undefined || (get(a[0]!).value as unknown) === null) {
                        throw new TypeError(inst.write ? `Cannot set properties of ${String(get(a[0]!).value)} (setting '${inst.method}')`
                            : `Cannot read properties of ${String(get(a[0]!).value)} (reading '${inst.method}')`);
                    }
                    set(inst, get(a[0]!));
                    break;
                case 'oop': {
                    const o = get(a[0]!).value as unknown as Record<string, number>;
                    // JS's own TypeError for a field of undefined, a value written evaluated first.
                    if (inst.fn === 'get') set(inst, { value: o[inst.field]!, undef: false });
                    else if (inst.fn === 'set') o[inst.field] = get(a[1]!).value as number;
                    else set(inst, { value: o === (get(a[1]!).value as unknown), undef: false });
                    break;
                }
                case 'object': {
                    const o: FnObject = shapedAs(inst.type, {});
                    const undef = new Set<string>();
                    inst.names.forEach((n, i) => {
                        const v = get(a[i]!);
                        o[n] = v.value as number;
                        if (v.undef) undef.add(n);
                    });
                    UNDEF_FIELDS.set(o, undef);
                    set(inst, { value: o, undef: false });
                    break;
                }
                case 'field': {
                    const { owner, key } = walk(get(a[0]!).value as FnObject, inst.path);
                    set(inst, { value: owner[key] as Value, undef: UNDEF_FIELDS.get(owner)?.has(key) ?? false });
                    break;
                }
                case 'setField': {
                    const { owner, key } = walk(get(a[0]!).value as FnObject, inst.path);
                    const v = get(a[1]!);
                    owner[key] = v.value as number;
                    let undef = UNDEF_FIELDS.get(owner);
                    if (!undef) UNDEF_FIELDS.set(owner, (undef = new Set()));
                    if (v.undef) undef.add(key); else undef.delete(key);
                    break;
                }
                case 'phi': throw new Error('ssa interp: a phi among instructions');
            }
        }
        } catch (e) {
            // To the handler, as from the last place that said a throw goes there.
            if (!scope) throw e;
            taken = caughtOf(e);
            prev = scope.from;
            at = scope.to;
            scope = null;
            continue;
        }
        const t = block.term!;
        if (t.k === 'return') return t.value === null ? { value: undefined, undef: false } : get(t.value);
        prev = at;
        at = t.k === 'jump' ? t.to : get(t.cond).value ? t.then : t.otherwise;
    }
}
