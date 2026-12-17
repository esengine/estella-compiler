// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright (c) 2024-present ESEngine Team
/**
 * Locals that borrow what they hold (ownership.ts), and ones that must own it: each owning case lets go of what the
 * local holds while the local still needs it, so a local wrongly borrowing would read freed memory.
 */

interface Pt { x: number; y: number }
interface Box { child: Pt; items: number[]; names: string[] }

/** Borrows: nothing lets go while `a` is needed. */
export function reads(ps: Pt[]): number {
    let s = 0;
    for (let i = 0; i < ps.length; i++) {
        const a = ps[i]!;
        s = s + a.x * 2 + a.y;
    }
    return s;
}

/** Owns: the array lets go of `a` (pop) before `a` is read. */
export function popped(ps: Pt[]): number {
    if (ps.length === 0) return -1;
    const a = ps[ps.length - 1]!;
    ps.pop();
    return a.x;
}

/** Owns: the element `a` is replaced. */
export function replaced(ps: Pt[], k: number): number {
    if (ps.length === 0) return -1;
    const a = ps[0]!;
    ps[0] = { x: k, y: k };
    return a.x + ps[0]!.x;
}

/** Owns: the field `a` came from is written. */
export function rewired(bs: Box[], q: Pt): number {
    if (bs.length === 0) return -1;
    const b = bs[0]!;
    const a = b.child;
    b.child = q;
    return a.x + b.child.x;
}

function drop(ps: Pt[]): number { ps.length = 0; return 0; }
function peek(ps: Pt[]): number { return ps.length > 0 ? ps[0]!.x : 0; }

/** Owns across a call that writes, which may let go of anything (`ps` and `qs` may be one array). */
export function calls(ps: Pt[], qs: Pt[]): number {
    if (ps.length === 0 || qs.length === 0) return -1;
    const a = ps[0]!;
    const b = qs[0]!;
    const n = peek(qs);
    drop(ps);
    return a.x + b.y + n;
}

/** Borrows: the pop comes after `a`'s last read in the pass, and `a` is written again before the next. */
export function popAfter(ps: Pt[]): number {
    let s = 0;
    for (let i = 0; i < ps.length && i < 20; i++) {
        const a = ps[i]!;
        s = s + a.x;
        if (s > 10) ps.pop();
    }
    return s;
}

/** Owns: a string the array lets go of (its length set to 0) is read after. */
export function cleared(ws: string[]): number {
    if (ws.length === 0) return -1;
    const w = ws[0]!;
    ws.length = 0;
    return w.length;
}

/** A borrowed object returned: counted for the caller. */
export function handed(ps: Pt[]): Pt {
    const a = ps[0]!;
    return a;
}

/** A borrowing local given another borrowing local, and one from an owning local written again. */
export function chains(ps: Pt[], qs: Pt[]): number {
    let a = ps[0]!;
    const b = qs[0]!;
    let s = a.x;
    a = b;
    s = s + a.y;
    let own: Pt[] = qs.slice(0);
    const c = own[0]!;
    own = [];
    return s + c.x + own.length;
}

/** A field of a borrowed object, kept after its array lets go of the object. */
export function fieldKept(bs: Box[]): number {
    if (bs.length === 0) return -1;
    const b = bs[0]!;
    const items = b.items;
    const names = b.names;
    bs.pop();
    return items.length + names.length;
}
