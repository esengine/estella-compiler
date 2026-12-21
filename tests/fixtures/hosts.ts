// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/** Objects JS holds, asked from compiled code: every exported function below `made` compiles, and does as TypeScript does. */

/** Of a type compiled code cannot hold: a list of functions of any kind. */
export class Bus {
    handlers: Function[] = [];
    count = 0;
    title = 'bus';
    open = true;
    limit: number | null = null;
    peer: Bus | null = null;
    readonly bag: Record<string, number> = { a: 1 };
    constructor(readonly log: string[] = []) {}
    add(n: number): number { this.count += n; this.log.push(`add ${n}`); return this.count; }
    name(prefix: string, loud?: boolean): string { this.log.push(`name ${prefix} ${String(loud)}`); return loud ? `${prefix}${this.title}`.toUpperCase() : prefix + this.title; }
    link(to: Bus | null): Bus { this.peer = to; return this; }
    find(n: number): Bus | undefined { return n > 0 ? this : undefined; }
    mix(v: number | string | null): number | string { this.log.push(`mix ${String(v)}`); return v ?? 'none'; }
    fail(n: number): number { this.log.push(`fail ${n}`); if (n > 50) throw new RangeError(`too many: ${n}`); if (n > 10) throw 'text'; if (n < 0) throw n; if (n === 0) throw new Custom(7); return n; }
    get half(): number { return this.count / 2; }
    set half(n: number) { this.count = n * 2; this.log.push('half'); }
    /** Not what its type says. */
    lie(): number { return 'x' as unknown as number; }
}
export class Custom extends Error { constructor(readonly code: number) { super(`code ${code}`); this.name = 'Custom'; } }
export const shared = new Bus();
export const tools: { readonly each: Function; twice(n: number): number } = { each: () => 0, twice: (n) => n * 2 };

export function counts(b: Bus, n: number): number { b.add(n); b.count += 2; b.count++; return b.add(1) + b.half; }
export function names(b: Bus, s: string): string { b.title = `${s}!`; b.title += '?'; return b.name(s, true) + b.name('p') + b.title.length; }
export function sets(b: Bus, n: number): string { b.half = n; b.open = n > 3; b.limit = n > 5 ? n : null; return `${b.open}${b.limit ?? 'no'}${b.limit === null}`; }
export function linked(b: Bus, n: number): string { const c = b.link(b).peer; const d = b.find(n); return `${c === b}${d === b}${d === undefined}${b.link(null).peer === null}${b.peer?.title ?? 'none'}`; }
export function walked(b: Bus, n: number): number { let at: Bus | null = b.link(n > 2 ? b : null); let k = 0; while (at && k < 5) { at.add(k); at = at.peer; k++; } return k; }
export function mixes(b: Bus, n: number, s: string): string { const v = n > 5 ? s : n > 0 ? n : null; return `${b.mix(v)}|${b.mix(s)}`; }
export function globalOnes(n: number): string { shared.add(n); return `${shared.title}${tools.twice(n)}`; }
export function keyed(b: Bus, k: string, n: number): string { b.bag['a']! += n; b.bag[k] = n; return `${b.bag['a']}${b.bag[k] ?? '-'}${b.bag['nope'] ?? 'none'}`; }
export function logged(b: Bus, n: number): string { b.add(1); return `${b.log.length > 0}${b.log[b.log.length - 1] ?? '-'}${b.log[n | 0] ?? 'out'}`; }
export function kinds(b: Bus): string { return `${typeof b}${typeof tools.each}${typeof b.peer}${Array.isArray(b.log)}${Array.isArray(b)}`; }
export function apart(b: Bus): string { const { title, count, peer } = b; return `${title}${count}${peer === null}`; }
export function caught(b: Bus, n: number): string {
    try { return `ok${b.fail(n)}`; } catch (e) {
        if (e instanceof RangeError) return `range ${e.message}`;
        if (e instanceof Custom) return `custom ${e.code}${e.name}`;
        return e instanceof Error ? 'error' : typeof e === 'string' ? `s${e}` : `n${e as number}`;
    } finally { b.add(100); }
}
export function uncaught(b: Bus, n: number): number { return b.fail(n) + 1; }
export function rethrown(b: Bus, n: number): number { try { return b.fail(n); } catch (e) { b.add(5); throw e; } }
export function nothing(b: Bus | null, n: number): number { return n > 0 ? b!.add(n) : b?.count ?? -1; }
export function lied(b: Bus): number { return b.lie() + 1; }
export function kept(b: Bus, n: number): number { const held: { bus: Bus; n: number } = { bus: b, n }; return held.n; }
class Counter { total = 0; note(b: Bus, n: number): this { this.total += b.add(n > 0 ? 1 : 2); return this; } }
export function through(b: Bus, n: number): number { const c = new Counter(); for (let i = 0; i < 4; i++) c.note(b, n + i); return c.total; }
/** An order JS keeps: what is asked first is done first. */
export function ordered(b: Bus): string { return `${b.add(1)}${b.count}${b.add(2)}${b.count * b.add(3)}`; }
